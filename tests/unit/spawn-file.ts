/**
 * Minimal child-process helper for tests that must execute real scripts.
 *
 * Returns the exit code and captured stdio without throwing on a nonzero exit,
 * so a test can assert on the failure itself (the built-in `execFile` promisified
 * API rejects and buries the captured output behind the error object).
 */
import { spawn } from "node:child_process";

export interface SpawnFileResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SpawnFileOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Explicit opt-out from the unit suite's offline guard (issue #695) for this
   * child process only. The guard reads `GUARD_OFFLINE_ALLOW=1`; the name is
   * kept here so a reviewer can grep for every deliberate exception.
   */
  allowNetwork?: boolean;
}

export function spawnFile(
  command: string,
  args: readonly string[],
  options: SpawnFileOptions = {},
): Promise<SpawnFileResult> {
  return new Promise((resolvePromise, reject) => {
    const env = { ...(options.env ?? process.env) };
    if (options.allowNetwork) env["GUARD_OFFLINE_ALLOW"] = "1";
    const child = spawn(command, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}
