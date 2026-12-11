import {
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_ASYNC_STARTED_EVENT,
	SUBAGENT_CONTROL_EVENT,
} from "../shared/types.ts";
import { previewDisplayText, sanitizeDisplayText } from "../shared/display-text.ts";

export const HERDR_FOREGROUND_CONTROL_CHANGED_EVENT = "pi-subagents:herdr:foreground-control-changed";
const DEFAULT_SOURCE = "pi-subagents:herdr";
const DEFAULT_TTL_MS = 120_000;
const DEFAULT_REFRESH_MS = 45_000;
const MAX_TASK_LABEL_CHARS = 80;
const MAX_WORKFLOW_LABEL_NODES = 128;
const MAX_WORKFLOW_LABEL_DEPTH = 8;

let metadataReportSeq = Date.now() * 1000;

function nextMetadataReportSeq(): number {
	metadataReportSeq = Math.max(metadataReportSeq + 1, Date.now() * 1000);
	return metadataReportSeq;
}

export interface HerdrStatusBridgeEvents {
	on(event: string, handler: (data: unknown) => void): (() => void) | void;
	emit(event: string, data: unknown): void;
}

export interface HerdrStatusRun {
	id: string;
	agent?: string;
	agents?: string[];
	/** A workflow owns busy state but is not itself a child agent. */
	coordinator?: true;
	/** Explicit launch/workflow label only; raw prompts never enter pane metadata. */
	taskLabel?: string;
	needsAttention?: boolean;
}

export interface HerdrStatusBridgeOptions {
	events: HerdrStatusBridgeEvents;
	env?: Record<string, string | undefined>;
	/** Current authoritative active-run projection, used before TTL refresh. */
	getRuns?: () => Iterable<HerdrStatusRun>;
	/** Current project panes opened by this Pi session. Views are excluded. */
	getProjectPaneCount?: () => number;
	runHerdr: (args: readonly string[]) => void | Promise<void>;
	ttlMs?: number;
	refreshMs?: number;
	timers?: {
		setInterval: typeof setInterval;
		clearInterval: typeof clearInterval;
	};
}

export interface HerdrStatusBridge {
	/**
	 * Binds the pane owner. Only the root interactive session may publish pane
	 * metadata or the Herdr Core root status: headless parents (print/json),
	 * non-UI harnesses, and child runtimes must never fight the pane's
	 * lifecycle authority over display state. Also re-syncs runs that survived
	 * a reload/resume.
	 */
	sessionStarted(input: { hasUI: boolean; runs: Iterable<HerdrStatusRun> }): void;
	syncRuns(): void;
	agentStarted(): void;
	/** The parent turn has settled. Pi writes its own resting status after this returns. */
	agentSettled(): void;
	promptOpened(): void;
	promptClosed(): void;
	compactionStarted(): void;
	/** Write the root record again after Pi replays the status it stored. */
	replay(): void;
	flush(): Promise<void>;
	dispose(): void;
}

const CORE_REPLAY_DELAYS_MS = [0, 50, 250];
const MAX_ROOT_MSG_BYTES = 2048;

function herdrCoreTerminal(env: Record<string, string | undefined>): boolean {
	return typeof env.HC_TERMINAL_ID === "string" && env.HC_TERMINAL_ID.trim().length > 0;
}

function encodeRootMessage(text: string): string {
	let bytes = Buffer.from(sanitizeDisplayText(text).trim(), "utf-8");
	if (bytes.length > MAX_ROOT_MSG_BYTES) {
		let end = MAX_ROOT_MSG_BYTES;
		while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
		bytes = bytes.subarray(0, end);
	}
	return bytes.toString("base64");
}

/** Root OSC 7501 record: no `id`. Herdr's working mark reads this record. */
function rootStatusReport(state: "working" | "idle", message?: string): string {
	const pairs = [`state=${state}`, "app=pi"];
	if (message) {
		const encoded = encodeRootMessage(message);
		if (encoded) pairs.push(`msg=${encoded}`);
	}
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedTaskLabel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = sanitizeDisplayText(value).trim();
	if (!normalized) return undefined;
	return previewDisplayText(normalized, MAX_TASK_LABEL_CHARS);
}

function workflowTaskLabel(data: Record<string, unknown>): string | undefined {
	const explicit = boundedTaskLabel(data.taskLabel);
	if (explicit) return explicit;
	if (!isRecord(data.workflowGraph) || !Array.isArray(data.workflowGraph.nodes)) return undefined;
	const currentNodeId = typeof data.workflowGraph.currentNodeId === "string" ? data.workflowGraph.currentNodeId : undefined;
	const nodes: Record<string, unknown>[] = [];
	const collect = (values: unknown[], depth: number): void => {
		if (depth > MAX_WORKFLOW_LABEL_DEPTH || nodes.length >= MAX_WORKFLOW_LABEL_NODES) return;
		for (const value of values) {
			if (nodes.length >= MAX_WORKFLOW_LABEL_NODES) return;
			if (!isRecord(value)) continue;
			nodes.push(value);
			if (Array.isArray(value.children)) collect(value.children, depth + 1);
		}
	};
	collect(data.workflowGraph.nodes, 0);
	const current = currentNodeId ? nodes.find((node) => node.id === currentNodeId) : undefined;
	const active = current ?? nodes.find((node) => node.status === "running") ?? nodes.find((node) => node.status === "pending");
	return boundedTaskLabel(active?.label);
}

function startedRun(data: unknown): HerdrStatusRun | undefined {
	if (!isRecord(data) || typeof data.id !== "string" || !data.id) return undefined;
	const taskLabel = workflowTaskLabel(data);
	// The workflow coordinator itself is not a running leaf: it starts with its
	// own `agent: "workflow"` identity, but its actual leaves each publish their
	// own start event separately. Counting the coordinator here would double it.
	const isWorkflowCoordinator = data.mode === "workflow";
	return {
		id: data.id,
		...(isWorkflowCoordinator ? { coordinator: true as const } : {}),
		...(!isWorkflowCoordinator && typeof data.agent === "string" ? { agent: data.agent } : {}),
		...(isWorkflowCoordinator
			? { agents: [] }
			: Array.isArray(data.agents) && data.agents.every((agent) => typeof agent === "string") ? { agents: data.agents as string[] } : {}),
		...(taskLabel ? { taskLabel } : {}),
	};
}

function completedRunId(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	const id = typeof data.runId === "string" ? data.runId : data.id;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function attentionRunId(data: unknown): string | undefined {
	if (!isRecord(data) || data.source !== "async" || !isRecord(data.event)) return undefined;
	if (data.event.type !== "needs_attention" || typeof data.event.runId !== "string" || !data.event.runId) return undefined;
	return data.event.runId;
}

export function registerHerdrStatusBridge(options: HerdrStatusBridgeOptions): HerdrStatusBridge {
	const env = options.env ?? process.env;
	const paneId = env.HERDR_PANE_ID;
	const paneEnabled = env.HERDR_ENV === "1" && typeof paneId === "string" && paneId.length > 0;
	// Herdr Core (`hc`, the desktop app) does not set HERDR_ENV. Its working mark is the root
	// OSC 7501 record, which Pi clears when its own turn settles. `herdr:busy` stays the
	// multiplexer signal and is not emitted here.
	const coreEnabled = herdrCoreTerminal(env)
		&& process.stdout.isTTY === true
		&& env.TERM !== "dumb"
		&& env.PI_PROGRAM_STATUS !== "0";
	const tracking = paneEnabled || coreEnabled;
	const runHerdr = options.runHerdr;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
	const timers = options.timers ?? { setInterval, clearInterval };
	const runs = new Map<string, HerdrStatusRun>();
	// Child attention is addressed to the parent agent, so it only adds ⚠ to the
	// metadata label and never raises Herdr's human-blocked state.
	const attentionRuns = new Set<string>();
	const acknowledgedAttention = new Set<string>();
	const subscriptions: Array<() => void> = [];
	let rootSession = false;
	let published = false;
	let busyRaised = false;
	let busyLabel: string | undefined;
	let disposed = false;
	let pendingReport: readonly string[] | undefined;
	let draining = false;
	let drainPromise = Promise.resolve();
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	// Pi stores its own root status and writes it after agent_settled returns, and again on
	// resume. These timers rewrite that record once Pi has had its turn.
	let parentSettled = true;
	let promptOpen = false;
	let overriding = false;
	let coreGeneration = 0;
	const coreTimers = new Set<ReturnType<typeof setTimeout>>();

	const activeAgentNames = (): string[] => [...new Set([...runs.values()].flatMap((run) => run.agents?.length ? run.agents : run.agent ? [run.agent] : []))];
	// Preserve the minimum count for ordinary runs with incomplete status;
	// only an empty workflow coordinator contributes zero child agents.
	const activeSubagentCount = (): number => [...runs.values()].reduce((total, run) =>
		total + (run.coordinator && !run.agents?.length ? 0 : Math.max(1, run.agents?.length ?? (run.agent ? 1 : 0))), 0);
	const activeTaskLabel = (): string | undefined => [...runs.values()].reverse().find((run) => run.taskLabel)?.taskLabel;

	const label = (includeAttention = false): string => {
		const agents = activeAgentNames();
		const activeCount = activeSubagentCount();
		const who = agents.length > 0
			? ` (${agents.slice(0, 3).join(", ")}${agents.length > 3 ? ", …" : ""})`
			: "";
		const panes = Math.max(0, options.getProjectPaneCount?.() ?? 0);
		const paneText = panes > 0 ? ` · ${panes} pane${panes === 1 ? "" : "s"}` : "";
		const task = activeTaskLabel();
		const taskText = task ? ` · ${task}` : "";
		const attention = includeAttention && attentionRuns.size > 0 ? " ⚠" : "";
		return `⏳ ${activeCount} subagent${activeCount === 1 ? "" : "s"}${who}${paneText}${taskText}${attention}`;
	};

	const titleSuffix = (): string | undefined => {
		if (runs.size === 0) return undefined;
		return `⏳${activeSubagentCount()}${attentionRuns.size > 0 ? "⚠" : ""}`;
	};

	const enqueue = (args: readonly string[]): void => {
		pendingReport = args;
		if (draining) return;
		draining = true;
		drainPromise = (async () => {
			while (pendingReport) {
				const next = pendingReport;
				pendingReport = undefined;
				try {
					await runHerdr(next);
				} catch {
					// Herdr integration is best effort; a later state transition or TTL
					// refresh retries with the newest desired snapshot.
				}
			}
		})().finally(() => {
			draining = false;
		});
	};

	const cancelCore = (): void => {
		coreGeneration += 1;
		for (const handle of coreTimers) clearTimeout(handle);
		coreTimers.clear();
	};

	const writeRoot = (state: "working" | "idle", message?: string): void => {
		process.stdout.write(rootStatusReport(state, message));
	};

	const applyCore = (): void => {
		if (!coreEnabled || !rootSession || disposed || !parentSettled || promptOpen) return;
		if (runs.size > 0) {
			overriding = true;
			writeRoot("working", label());
			return;
		}
		if (!overriding) return;
		overriding = false;
		writeRoot("idle");
	};

	const scheduleCore = (): void => {
		const ticket = ++coreGeneration;
		for (const handle of coreTimers) clearTimeout(handle);
		coreTimers.clear();
		if (!coreEnabled || !rootSession || disposed || !parentSettled || promptOpen) return;
		for (const delay of CORE_REPLAY_DELAYS_MS) {
			const handle = setTimeout(() => {
				coreTimers.delete(handle);
				if (ticket !== coreGeneration) return;
				applyCore();
			}, delay);
			handle.unref?.();
			coreTimers.add(handle);
		}
	};

	const onContinue = (): void => {
		if (!parentSettled || promptOpen || (runs.size === 0 && !overriding)) return;
		scheduleCore();
	};

	const publish = (): void => {
		if (!paneEnabled || !rootSession || disposed || !paneId) return;
		if (runs.size === 0 && !published) return;
		const seq = String(nextMetadataReportSeq());
		if (runs.size === 0) {
			published = false;
			enqueue([
				"pane", "report-metadata", paneId,
				"--source", DEFAULT_SOURCE,
				"--agent", "pi",
				"--applies-to-source", "herdr:pi",
				"--clear-state-labels",
				"--clear-token", "summary",
				"--clear-token", "title-suffix",
				"--seq", seq,
			]);
			return;
		}
		const text = label(true);
		const suffix = titleSuffix();
		published = true;
		enqueue([
			"pane", "report-metadata", paneId,
			"--source", DEFAULT_SOURCE,
			"--agent", "pi",
			"--applies-to-source", "herdr:pi",
			"--state-label", `idle=${text}`,
			"--state-label", `done=${text}`,
			"--state-label", `working=${text}`,
			"--token", `summary=${text}`,
			...(suffix ? ["--token", `title-suffix=${suffix}`] : []),
			"--ttl-ms", String(ttlMs),
			"--seq", seq,
		]);
	};

	const syncRefreshTimer = (): void => {
		if (paneEnabled && runs.size > 0 && refreshMs > 0 && !refreshTimer) {
			refreshTimer = timers.setInterval(() => refresh(), refreshMs);
			refreshTimer.unref?.();
		} else if ((!paneEnabled || runs.size === 0 || refreshMs <= 0) && refreshTimer) {
			timers.clearInterval(refreshTimer);
			refreshTimer = undefined;
		}
	};

	const syncBusy = (): void => {
		if (!paneEnabled || !rootSession || disposed) return;
		if (runs.size > 0) {
			const text = label();
			if (busyRaised && busyLabel === text) return;
			if (busyRaised) options.events.emit("herdr:busy", { active: false });
			busyRaised = true;
			busyLabel = text;
			options.events.emit("herdr:busy", { active: true, label: text });
			return;
		}
		if (busyRaised) {
			busyRaised = false;
			busyLabel = undefined;
			options.events.emit("herdr:busy", { active: false });
		}
	};

	const clearAttention = (): void => {
		attentionRuns.clear();
		publish();
	};

	const raiseAttention = (runId: string): void => {
		if (!rootSession || attentionRuns.has(runId)) return;
		acknowledgedAttention.delete(runId);
		attentionRuns.add(runId);
		publish();
	};

	const replaceRuns = (nextRuns: Iterable<HerdrStatusRun>): void => {
		const activeIds = new Set<string>();
		runs.clear();
		attentionRuns.clear();
		for (const run of nextRuns) {
			if (!run || typeof run.id !== "string" || !run.id) continue;
			activeIds.add(run.id);
			const taskLabel = boundedTaskLabel(run.taskLabel);
			const { taskLabel: _rawTaskLabel, ...sanitizedRun } = run;
			runs.set(run.id, { ...sanitizedRun, ...(taskLabel ? { taskLabel } : {}) });
			if (!run.needsAttention) {
				acknowledgedAttention.delete(run.id);
			} else if (!acknowledgedAttention.has(run.id)) {
				attentionRuns.add(run.id);
			}
		}
		for (const id of acknowledgedAttention) {
			if (!activeIds.has(id)) acknowledgedAttention.delete(id);
		}
		syncBusy();
		syncRefreshTimer();
		publish();
		scheduleCore();
	};

	const refresh = (): void => {
		if (!options.getRuns) {
			publish();
			scheduleCore();
			return;
		}
		try {
			replaceRuns(options.getRuns());
		} catch {
			// Keep the last known active projection and retry on the next refresh.
			publish();
			scheduleCore();
		}
	};

	const subscribe = (event: string, handler: (data: unknown) => void): void => {
		const unsubscribe = options.events.on(event, handler);
		if (typeof unsubscribe === "function") subscriptions.push(unsubscribe);
	};

	if (coreEnabled && process.platform !== "win32") process.on("SIGCONT", onContinue);

	if (tracking) {
		subscribe(HERDR_FOREGROUND_CONTROL_CHANGED_EVENT, () => {
			if (rootSession && options.getRuns) refresh();
		});
		subscribe(SUBAGENT_ASYNC_STARTED_EVENT, (data) => {
			if (!rootSession) return;
			const run = startedRun(data);
			if (!run) return;
			acknowledgedAttention.delete(run.id);
			runs.set(run.id, run);
			syncBusy();
			syncRefreshTimer();
			publish();
			scheduleCore();
		});
		subscribe(SUBAGENT_ASYNC_COMPLETE_EVENT, (data) => {
			if (!rootSession) return;
			const id = completedRunId(data);
			if (!id || !runs.delete(id)) return;
			acknowledgedAttention.delete(id);
			attentionRuns.delete(id);
			syncBusy();
			syncRefreshTimer();
			publish();
			scheduleCore();
		});
		subscribe(SUBAGENT_CONTROL_EVENT, (data) => {
			if (!rootSession) return;
			const runId = attentionRunId(data);
			if (!runId || !runs.has(runId)) return;
			raiseAttention(runId);
		});
	}

	return {
		agentStarted() {
			parentSettled = false;
			overriding = false;
			cancelCore();
			for (const id of attentionRuns) acknowledgedAttention.add(id);
			clearAttention();
		},
		agentSettled() {
			parentSettled = true;
			scheduleCore();
		},
		promptOpened() {
			promptOpen = true;
			cancelCore();
		},
		promptClosed() {
			promptOpen = false;
			if (parentSettled) scheduleCore();
		},
		compactionStarted() {
			cancelCore();
		},
		replay() {
			if (parentSettled && !promptOpen) scheduleCore();
		},
		sessionStarted({ hasUI, runs: restoredRuns }) {
			if (!tracking || disposed || hasUI !== true) return;
			rootSession = true;
			replaceRuns(restoredRuns);
		},
		syncRuns() {
			if (!tracking || !rootSession || disposed) return;
			refresh();
		},
		async flush() {
			while (draining || pendingReport) await drainPromise;
		},
		dispose() {
			if (disposed) return;
			cancelCore();
			if (coreEnabled && process.platform !== "win32") process.off("SIGCONT", onContinue);
			if (overriding && coreEnabled && rootSession) writeRoot("idle");
			overriding = false;
			clearAttention();
			acknowledgedAttention.clear();
			runs.clear();
			syncBusy();
			syncRefreshTimer();
			publish();
			for (const unsubscribe of subscriptions) unsubscribe();
			disposed = true;
		},
	};
}
