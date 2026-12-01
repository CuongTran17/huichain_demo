import assert from "node:assert/strict";
import { it } from "node:test";
import { encodeEventTopics, type PublicClient } from "viem";
import { readClassroomSnapshot } from "../classroom/chain.js";
import { classroomAbi } from "../shared/classroom-abi.js";
import { PAIR, ROUTER, USDC } from "../shared/config.js";

const wire = "0x1111111111111111111111111111111111111111";
const emptyMember = { account: "0x0000000000000000000000000000000000000000", joined: false,
  contributedThisPeriod: false, received: false, bidSubmitted: false, annualBps: 0,
  totalContributed: 0n, remainingDebt: 0n, lockedEth: 0n, winningInterest: 0n, payoutPeriod: 0,
  claimableUsdc: 0n, claimableEth: 0n, repaidUsdc: 0n, recoveredUsdc: 0n, ethSold: 0n,
  liquidationProcessed: false, principalAllocated: 0n, interestAllocated: 0n };
const state = { phase: 0, period: 0, deadline: 0n, currentCandidate: 6, triggerMask: 0, freezeReason: 0,
  retainedInterest: 0n, usedInterest: 0n, distributedInterest: 0n, principalLoss: 0n,
  obligationUncollected: 0n, defaultInterestUsed: 0n, commonInterestUsed: 0n, unallocatedUsdc: 0n };

it("reads a single block and rejects missing event history instead of inventing zero", async t => {
  const seen: bigint[] = [];
  const memberIds: number[] = [];
  const client = {
    getBlock: async () => ({ number: 42n, timestamp: 100n }),
    getBalance: async ({ blockNumber }: { blockNumber: bigint }) => { seen.push(blockNumber); return 0n; },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      assert.equal(fromBlock, 10n); assert.equal(toBlock, 42n); return [];
    },
    readContract: async ({ functionName, blockNumber, args }: { functionName: string; blockNumber: bigint; args?: number[] }) => {
      seen.push(blockNumber);
      if (functionName === "getState") return state;
      if (functionName === "host") return wire;
      if (functionName === "memberCount") return 0;
      if (functionName === "settlementFinalized") return false;
      if (functionName === "usdc") return USDC;
      if (functionName === "pair") return PAIR;
      if (functionName === "router") return ROUTER;
      if (functionName === "POT") return 600_000_000n;
      if (functionName === "collateralRatioBps") return 18000;
      if (functionName === "getMember") { memberIds.push(args![0]); return emptyMember; }
      if (functionName === "balanceOf") return 0n;
      if (functionName === "getReserves") return [1n, 1n, 0];
      throw new Error(`unexpected ${functionName}`);
    },
  } as unknown as PublicClient;
  const result = await readClassroomSnapshot(client, wire, 10n);
  assert.equal(result.blockNumber, 42n);
  assert.equal(result.members.length, 6);
  assert.equal(result.readiness.length, 6);
  assert.deepEqual(memberIds, [0, 1, 2, 3, 4, 5]);
  assert.ok(seen.length > 5 && seen.every(n => n === 42n));
  const broken = { ...client, getLogs: async () => { throw new Error("RPC logs unavailable"); } } as unknown as PublicClient;
  await assert.rejects(readClassroomSnapshot(broken, wire, 10n), /RPC logs unavailable/);
  const wrongRoute = { ...client, readContract: async (args: { functionName: string }) =>
    args.functionName === "usdc" ? wire : client.readContract(args as never) } as unknown as PublicClient;
  await assert.rejects(readClassroomSnapshot(wrongRoute, wire, 10n), /không khớp/i);

  const head = 100_010n;
  const applicant = "0x2222222222222222222222222222222222222222";
  const eventBlocks = [10n, 50_009n, 50_010n, 100_009n, head];
  const ranged = {
    ...client,
    getBlock: async () => ({ number: head, timestamp: 100n }),
    getLogs: async ({ address, fromBlock, toBlock }: { address: string; fromBlock: bigint; toBlock: bigint }) => {
      assert.equal(address, wire);
      assert.ok(toBlock >= fromBlock && toBlock - fromBlock < 50_000n, "RPC limit is 50,000 blocks");
      assert.ok(fromBlock >= 10n && toBlock <= head);
      return eventBlocks.filter(n => n >= fromBlock && n <= toBlock).map(blockNumber => ({
        blockNumber, transactionHash: "0x01", data: "0x",
        topics: encodeEventTopics({ abi: classroomAbi, eventName: "JoinRequested", args: { account: applicant } }),
      }));
    },
  } as unknown as PublicClient;
  const paged = await readClassroomSnapshot(ranged, wire, 10n);
  assert.deepEqual(paged.history.map(item => item.blockNumber), eventBlocks);
  assert.deepEqual(paged.applicants, [applicant]);

  const missingPage = { ...ranged, getLogs: async (args: { fromBlock: bigint }) => {
    if (args.fromBlock > 10n) throw new Error("RPC page unavailable");
    return ranged.getLogs(args);
  } } as unknown as PublicClient;
  await assert.rejects(readClassroomSnapshot(missingPage, wire, 10n), /RPC page unavailable/);

  const archiveFetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.origin, "https://eth-sepolia.blockscout.com");
    assert.equal(url.searchParams.get("address"), wire);
    assert.equal(url.searchParams.get("fromBlock"), "10");
    assert.equal(url.searchParams.get("toBlock"), "100009");
    const topics = encodeEventTopics({ abi: classroomAbi, eventName: "JoinRequested", args: { account: applicant } });
    return Response.json({ status: "1", message: "OK", result: [100_009n, 50_010n, 50_009n, 10n].map(block => ({
      blockNumber: `0x${block.toString(16)}`, transactionHash: "0x02", logIndex: "0x1", data: "0x",
      topics: [...topics, null],
    })) });
  });
  const pruned = { ...ranged, getLogs: async (args: { fromBlock: bigint }) => {
    if (args.fromBlock === 50_010n) throw new Error("Pruned history unavailable");
    return ranged.getLogs(args);
  } } as unknown as PublicClient;
  const recovered = await readClassroomSnapshot(pruned, wire, 10n);
  assert.deepEqual(recovered.history.map(item => item.blockNumber), eventBlocks);
  assert.deepEqual(recovered.applicants, [applicant]);
  assert.deepEqual((await readClassroomSnapshot(pruned, wire, 10n)).history, recovered.history);
  assert.equal(archiveFetch.mock.callCount(), 1);

  const completedWire = "0x6e8751Ca3b0a9Dc8F6A2E3139A57C3DE65290C6A";
  const checkpointClient = {
    ...client,
    getBlock: async () => ({ number: 12_248_550n, timestamp: 100n }),
    getLogs: async ({ address, fromBlock, toBlock }: { address: string; fromBlock: bigint; toBlock: bigint }) => {
      assert.equal(address, completedWire);
      assert.equal(fromBlock, 12_248_539n);
      assert.equal(toBlock, 12_248_550n);
      return [];
    },
  } as unknown as PublicClient;
  const historical = await readClassroomSnapshot(checkpointClient, completedWire, 11_969_004n);
  assert.equal(historical.history.filter(log => log.event === "Contributed").length, 36);
  assert.equal(historical.history.filter(log => log.event === "PayoutClaimed").length, 6);
  assert.equal(archiveFetch.mock.callCount(), 1);
});
