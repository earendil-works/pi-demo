/**
 * Small child-process helpers. Everything here returns promises and never
 * leaves a zombie behind.
 */
import { type ChildProcess, spawn } from "node:child_process";

export interface RunResult { code: number; stdout: string; stderr: string }

/** Run to completion, capture output. Never throws on non-zero exit. */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : undefined;
    child.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    child.on("error", (err) => { if (timer) clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(err) }); });
    if (opts.input) child.stdin.end(opts.input); else child.stdin.end();
  });
}

/** Resolve when the process exits. */
export function onExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

/**
 * Graceful stop: SIGTERM, wait, then SIGKILL. ffmpeg and micrec both treat
 * SIGTERM as "finish writing and exit" - SIGKILL would leave a headerless file.
 */
export async function stopGracefully(child: ChildProcess | undefined, graceMs = 20_000): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([onExit(child).then(() => true), sleep(graceMs).then(() => false)]);
  if (!exited) child.kill("SIGKILL");
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
