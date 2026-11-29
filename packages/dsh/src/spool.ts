import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, watch, writeFileSync } from "node:fs";
import { readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Core, ExternalEvent } from "@pa-agentmsg/core";

export function defaultDataDir(): string {
  return join(process.env.PA_DATA_DIR || process.env.DSH_HOME || join(homedir(), ".dsh"), "pa-agentmsg");
}

export function writeSpool(dataDir: string, event: ExternalEvent): void {
  const dir = join(dataDir, "spool");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, randomUUID());
  writeFileSync(file + ".tmp", JSON.stringify(event), { mode: 0o600, flag: "wx" });
  renameSync(file + ".tmp", file + ".json");
}

export function watchSpool(dataDir: string, publish: Core["publish"], warn: (text: string) => void) {
  const dir = join(dataDir, "spool");
  const bad = join(dir, "bad");
  mkdirSync(bad, { recursive: true });
  let stopped = false;
  const active = new Set<string>();
  async function processFile(file: string) {
    if (stopped || active.has(file) || !file.endsWith(".json")) return;
    active.add(file);
    const path = join(dir, file);
    try {
      const raw = await readFile(path, "utf8");
      if (stopped) return;
      let event: ExternalEvent;
      try { event = JSON.parse(raw); }
      catch { await rename(path, join(bad, file)); return; }
      const ack = await publish(event);
      if (ack.accepted || ack.duplicate) await unlink(path);
      else await rename(path, join(bad, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT" && !stopped) warn("有一条待收消息读不进来，稍后再试。");
    } finally {
      active.delete(file);
    }
  }
  async function scan() {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      await Promise.all(entries.filter(entry => entry.isFile()).map(entry => processFile(entry.name)));
    } catch { if (!stopped) warn("暂时读不到待收目录，稍后再试。"); }
  }
  const watcher = watch(dir, { persistent: false }, (_event, file) => {
    if (file) void processFile(file);
    else void scan();
  });
  watcher.on("error", () => {
    watcher.close();
    if (!stopped) warn("待收目录监听中断，改为定期检查。");
  });
  const timer = setInterval(() => void scan(), 5000).unref();
  void scan();
  return () => {
    stopped = true;
    clearInterval(timer);
    watcher.close();
  };
}
