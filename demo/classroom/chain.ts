import { decodeEventLog, type Address, type Hex, type Log, type PublicClient } from "viem";
import { classroomAbi } from "../shared/classroom-abi.js";
import { PAIR, ROUTER, USDC } from "../shared/config.js";
import { MEMBER_COUNT } from "./model.js";
import completedWireHistory from "./completed-wire-history.json" with { type: "json" };

export const tokenAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;
const pairAbi = [
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
] as const;

export type State = {
  phase: number; period: number; deadline: bigint; currentCandidate: number; triggerMask: number;
  freezeReason: number; retainedInterest: bigint; usedInterest: bigint; distributedInterest: bigint;
  principalLoss: bigint; obligationUncollected: bigint; defaultInterestUsed: bigint;
  commonInterestUsed: bigint; unallocatedUsdc: bigint;
};
export type Member = {
  account: Address; joined: boolean; contributedThisPeriod: boolean; received: boolean;
  bidSubmitted: boolean; annualBps: number; totalContributed: bigint; remainingDebt: bigint;
  lockedEth: bigint; winningInterest: bigint; payoutPeriod: number; claimableUsdc: bigint;
  claimableEth: bigint; repaidUsdc: bigint; recoveredUsdc: bigint; ethSold: bigint;
  liquidationProcessed: boolean; principalAllocated: bigint; interestAllocated: bigint;
};
export type HistoryItem = { event: string; blockNumber: bigint; transactionHash: `0x${string}`; args: Record<string, unknown> };
export type ClassroomSnapshot = {
  blockNumber: bigint; blockTimestamp: bigint; state: State; members: Member[];
  applicants: Address[]; host: Address; memberCount: number; history: HistoryItem[];
  settlementFinalized: boolean;
  usdcBalance: bigint; ethBalance: bigint; reserveUsdc: bigint; reserveWeth: bigint;
  claimEth?: bigint;
  readiness: { usdc: bigint; eth: bigint; allowance: bigint }[]; wire: Address;
};

const LOG_PAGE_SIZE = 50_000n; // PublicNode counts both endpoints of an eth_getLogs range.

type ClassroomLog = Pick<Log<bigint, number, false>, "blockNumber" | "transactionHash" | "data" | "topics">;
type ExplorerLog = { blockNumber: Hex; transactionHash: Hex; data: Hex; topics: (Hex | null)[]; logIndex: Hex };
const EXPLORER_LOG_LIMIT = 1_000;
const archivedHistory = new WeakMap<PublicClient, { key: string; logs: Promise<ClassroomLog[]> }>();

async function readBlockscoutLogs(wire: Address, fromBlock: bigint, toBlock: bigint): Promise<ClassroomLog[]> {
  const url = new URL("https://eth-sepolia.blockscout.com/api");
  url.search = new URLSearchParams({ module: "logs", action: "getLogs", address: wire,
    fromBlock: String(fromBlock), toBlock: String(toBlock) }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Blockscout không trả được lịch sử Sepolia (HTTP ${response.status}).`);
  const { status, message, result } = await response.json() as {
    status: string; message: string; result: ExplorerLog[] | string;
  };
  if (status === "0" && message === "No logs found" && Array.isArray(result) && !result.length) return [];
  if (status !== "1" || !Array.isArray(result)) throw new Error(`Blockscout không trả được lịch sử Sepolia: ${message}.`);
  // The endpoint can truncate at 1,000 results. Split a full page before using it.
  if (result.length >= EXPLORER_LOG_LIMIT) {
    if (fromBlock === toBlock) throw new Error("Blockscout không trả đủ sự kiện trong một block.");
    const middle = (fromBlock + toBlock) / 2n;
    return [...await readBlockscoutLogs(wire, fromBlock, middle), ...await readBlockscoutLogs(wire, middle + 1n, toBlock)];
  }
  return normalizeExplorerLogs(result);
}

function normalizeExplorerLogs(result: ExplorerLog[]): ClassroomLog[] {
  return result.map(log => {
    const [selector, ...indexed] = log.topics;
    if (!selector) throw new Error("Blockscout trả về sự kiện thiếu chữ ký.");
    return { blockNumber: BigInt(log.blockNumber), transactionHash: log.transactionHash, data: log.data,
      topics: [selector, ...indexed.filter((topic): topic is Hex => topic !== null)] as [Hex, ...Hex[]],
      logIndex: BigInt(log.logIndex) };
  }).sort((a, b) => a.blockNumber === b.blockNumber
    ? Number(a.logIndex - b.logIndex) : a.blockNumber < b.blockNumber ? -1 : 1);
}

async function readClassroomLogs(client: PublicClient, wire: Address, deployBlock: bigint, blockNumber: bigint) {
  if (deployBlock > blockNumber) throw new Error("Block triển khai nằm sau block Sepolia mới nhất.");

  const pages: ClassroomLog[][] = [];
  const checkpoint = BigInt(completedWireHistory.throughBlock);
  const useCheckpoint = wire.toLowerCase() === completedWireHistory.wire.toLowerCase()
    && deployBlock === BigInt(completedWireHistory.fromBlock);
  const firstBlock = useCheckpoint ? checkpoint + 1n : deployBlock;
  const finalPageStart = firstBlock + ((blockNumber - firstBlock) / LOG_PAGE_SIZE) * LOG_PAGE_SIZE;
  // Read recent logs first so one indexer request can cover the entire pruned prefix.
  for (let fromBlock = finalPageStart; blockNumber >= firstBlock && fromBlock >= firstBlock; fromBlock -= LOG_PAGE_SIZE) {
    const pageEnd = fromBlock + LOG_PAGE_SIZE - 1n;
    const toBlock = pageEnd < blockNumber ? pageEnd : blockNumber;
    const key = `${wire}:${firstBlock}:${toBlock}`;
    const cached = archivedHistory.get(client);
    if (cached?.key === key) {
      pages.push(await cached.logs);
      break;
    }
    try {
      pages.push(await client.getLogs({ address: wire, fromBlock, toBlock }));
    } catch (error) {
      if (!/pruned history unavailable/i.test(String(error))) throw error;
      const existing = archivedHistory.get(client);
      const logs = existing?.key === key ? existing.logs : readBlockscoutLogs(wire, firstBlock, toBlock);
      archivedHistory.set(client, { key, logs });
      try {
        pages.push(await logs);
      } catch (archiveError) {
        if (archivedHistory.get(client)?.logs === logs) archivedHistory.delete(client);
        throw archiveError;
      }
      break;
    }
  }
  if (useCheckpoint) {
    const knownLogs = normalizeExplorerLogs(completedWireHistory.logs as ExplorerLog[]);
    pages.push(knownLogs.filter(log => log.blockNumber <= blockNumber));
  }
  return pages.reverse().flat();
}

export async function readClassroomSnapshot(client: PublicClient, wire: Address, deployBlock: bigint): Promise<ClassroomSnapshot> {
  const block = await client.getBlock();
  const blockNumber = block.number;
  const readWire = (functionName: "getState" | "getMember" | "host" | "memberCount" | "settlementFinalized" | "usdc" | "pair" | "router" | "POT" | "collateralRatioBps", args?: readonly [number]) =>
    client.readContract({ address: wire, abi: classroomAbi, functionName, args, blockNumber } as never);
  const [state, host, memberCount, settlementFinalized, token, pair, router, pot, ratio, usdcBalance, ethBalance, reserves, logs] = await Promise.all([
    readWire("getState") as Promise<State>, readWire("host") as Promise<Address>, readWire("memberCount") as Promise<number>,
    readWire("settlementFinalized") as Promise<boolean>,
    readWire("usdc") as Promise<Address>, readWire("pair") as Promise<Address>, readWire("router") as Promise<Address>,
    readWire("POT") as Promise<bigint>, readWire("collateralRatioBps") as Promise<number>,
    client.readContract({ address: USDC, abi: tokenAbi, functionName: "balanceOf", args: [wire], blockNumber }),
    client.getBalance({ address: wire, blockNumber }),
    client.readContract({ address: PAIR, abi: pairAbi, functionName: "getReserves", blockNumber }),
    readClassroomLogs(client, wire, deployBlock, blockNumber),
  ]);
  if (token.toLowerCase() !== USDC || pair.toLowerCase() !== PAIR || router.toLowerCase() !== ROUTER ||
    pot !== 600_000_000n || ratio !== 18000 || memberCount > MEMBER_COUNT)
    throw new Error("Contract dây hụi không khớp cấu hình demo sáu người. Kiểm tra lại địa chỉ Sepolia trước khi ký.");
  const members = await Promise.all(Array.from({ length: MEMBER_COUNT }, (_, i) => readWire("getMember", [i]) as Promise<Member>));
  const readiness = await Promise.all(members.map(async member => {
    if (!member.joined) return { usdc: 0n, eth: 0n, allowance: 0n };
    const [usdc, eth, allowance] = await Promise.all([
      client.readContract({ address: USDC, abi: tokenAbi, functionName: "balanceOf", args: [member.account], blockNumber }),
      client.getBalance({ address: member.account, blockNumber }),
      client.readContract({ address: USDC, abi: tokenAbi, functionName: "allowance", args: [member.account, wire], blockNumber }),
    ]);
    return { usdc, eth, allowance };
  }));
  const history: HistoryItem[] = logs.map(log => {
    const decoded = decodeEventLog({ abi: classroomAbi, data: log.data, topics: log.topics });
    return { event: decoded.eventName, blockNumber: log.blockNumber, transactionHash: log.transactionHash,
      args: decoded.args as Record<string, unknown> };
  });
  const approved = new Set(members.filter(member => member.joined).map(member => member.account.toLowerCase()));
  const applicants = [...new Set(history.filter(item => item.event === "JoinRequested")
    .map(item => String(item.args.account) as Address))].filter(account => !approved.has(account.toLowerCase()));
  const claimEth = state.phase === 3 && !members[state.currentCandidate]?.received
    ? await client.readContract({ address: wire, abi: classroomAbi, functionName: "requiredCollateral", blockNumber })
    : undefined;
  return { blockNumber, blockTimestamp: block.timestamp, state, members, applicants, host, memberCount, settlementFinalized,
    history, usdcBalance, ethBalance, reserveUsdc: reserves[0], reserveWeth: reserves[1], claimEth, readiness, wire };
}
