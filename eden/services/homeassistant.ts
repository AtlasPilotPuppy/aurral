import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { paths, REPO_ROOT } from "../state.ts";
import { local, until, type Service } from "./service.ts";

export const HA_TOKEN = "eden-token";
export const HA_SPEAKERS = ["media_player.eden_kitchen", "media_player.eden_whole_home"] as const;

const isLive = async (port: number) => {
  const response = await fetch(`${local(port)}/api/`).catch(() => null);
  return response?.ok ?? false;
};

const runningPid = () => {
  if (!existsSync(paths.hassPid)) return null;
  const pid = Number(readFileSync(paths.hassPid, "utf8"));
  const { stdout, error } = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
  if (error) return null;
  return Number.isInteger(pid) && stdout.includes("standins/homeassistant.ts") ? pid : null;
};

// A Home Assistant stand-in on the host. The speakers in it fetch music from Aurral
// themselves, so it has to reach Aurral at its own address, which a container could not.
export const hass: Service = {
  containers: [],
  about: (ports) =>
    `${local(ports.hass)} is Home Assistant with Kitchen and Whole home speakers (token ${HA_TOKEN})`,
  async start(ports) {
    if (await isLive(ports.hass)) return;
    mkdirSync(paths.hass, { recursive: true });
    const log = openSync(path.join(paths.hass, "homeassistant.log"), "a");
    const child = spawn(process.execPath, ["eden/standins/homeassistant.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: String(ports.hass), EDEN_HA_TOKEN: HA_TOKEN },
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
    writeFileSync(paths.hassPid, String(child.pid));
    await until("the Home Assistant stand-in", () => isLive(ports.hass), 30_000);
  },
  async stop() {
    const pid = runningPid();
    if (pid) {
      process.kill(-pid, "SIGTERM");
      await until("the Home Assistant stand-in to stop", async () => runningPid() === null, 15_000);
    }
    rmSync(paths.hassPid, { force: true });
  },
  async setup({ ports, api }) {
    await api.put("/speakers", {
      haUrl: local(ports.hass),
      token: HA_TOKEN,
      externalBaseUrl: local(ports.aurralApi),
      entities: [...HA_SPEAKERS],
      enabled: true,
    });
  },
};
