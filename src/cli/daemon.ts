import { execFileSync, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProcessAlive, readPidFile } from "../adapters/outbound/logging/pid-lock.js";
import { loadConfig, loadDotEnvFile } from "../bootstrap/config.js";

const WINDOWS_STARTUP_FILENAME = "AgyHarnessDaemon.vbs";
const WINDOWS_ADMIN_TASK_NAME = "AgyHarnessDaemonAdmin";
const LINUX_SERVICE_NAME = "agy-harness.service";
const MACOS_PLIST_LABEL = "com.agy-harness.daemon";

function main(): void {
  loadDotEnvFile();
  const config = loadConfig();
  const args = process.argv.slice(2);
  const subcommand = (args.find((a) => !a.startsWith("-")) ?? "status").toLowerCase();
  const elevated = args.includes("--elevated") || args.includes("--admin");
  const yolo = args.includes("--yolo") || args.includes("--bypass");
  const projectRoot = config.projectRoot;
  const entryScript = path.join(projectRoot, "dist", "main.js");

  switch (subcommand) {
    case "install":
      installDaemon(projectRoot, entryScript, { elevated, yolo });
      break;
    case "uninstall":
      uninstallDaemon(projectRoot, config.pidFilePath);
      break;
    case "start":
      startDaemon(projectRoot, entryScript, config.pidFilePath, { elevated, yolo });
      break;
    case "stop":
      stopDaemon(config.pidFilePath);
      break;
    case "status":
      printStatus(config.pidFilePath, config.logFilePath);
      break;
    case "logs":
      printLogs(config.logFilePath);
      break;
    default:
      console.error("Usage: tsx src/cli/daemon.ts <install|uninstall|start|stop|status|logs>");
      process.exit(1);
  }
}

function ensureBuilt(entryScript: string): void {
  if (!fsSync.existsSync(entryScript)) {
    throw new Error(`Build artifact missing at ${entryScript}. Run \`npm run build\` first.`);
  }
}

function getWindowsStartupScriptPath(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(
    appData,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    WINDOWS_STARTUP_FILENAME,
  );
}

function isWindowsAdminTaskInstalled(): boolean {
  if (process.platform !== "win32") return false;
  return (
    spawnSync("schtasks", ["/Query", "/TN", WINDOWS_ADMIN_TASK_NAME], { stdio: "ignore" }).status ===
    0
  );
}

function buildWindowsLauncherVbs(
  projectRoot: string,
  entryScript: string,
  yolo: boolean,
): string {
  const nodeExe = process.execPath;
  const extraFlags = yolo ? " --daemon --yolo" : " --daemon";
  // Hidden WScript launcher (window style 0) starts the daemon with no flashing console window.
  return (
    [
      'Set shell = CreateObject("WScript.Shell")',
      `shell.CurrentDirectory = "${escapeVbs(projectRoot)}"`,
      `shell.Run """${escapeVbs(nodeExe)}"" ""${escapeVbs(entryScript)}""${extraFlags}", 0, False`,
    ].join("\r\n") + "\r\n"
  );
}

function installDaemon(
  projectRoot: string,
  entryScript: string,
  opts: { elevated: boolean; yolo: boolean },
): void {
  ensureBuilt(entryScript);

  if (process.platform === "win32") {
    const dataDir = path.join(projectRoot, "data");
    fsSync.mkdirSync(dataDir, { recursive: true });

    const vbsContent = buildWindowsLauncherVbs(projectRoot, entryScript, opts.yolo);
    const localLauncher = path.join(dataDir, "launch-daemon.vbs");
    const startupLauncher = getWindowsStartupScriptPath();
    fsSync.writeFileSync(localLauncher, vbsContent, "utf8");

    if (opts.elevated) {
      const res = spawnSync(
        "schtasks",
        [
          "/Create",
          "/F",
          "/SC",
          "ONLOGON",
          "/RL",
          "HIGHEST",
          "/TN",
          WINDOWS_ADMIN_TASK_NAME,
          "/TR",
          `wscript.exe "${localLauncher}"`,
        ],
        { stdio: "inherit" },
      );
      if (res.status !== 0) {
        throw new Error(
          "Elevated task installation requires running this command from an Administrator PowerShell/Terminal.",
        );
      }
      // Avoid launching twice at logon if switching from standard user Startup launcher.
      if (fsSync.existsSync(startupLauncher)) {
        fsSync.unlinkSync(startupLauncher);
      }
      console.log(
        `[OK] Installed elevated Windows task "${WINDOWS_ADMIN_TASK_NAME}" -> ${localLauncher}`,
      );
      return;
    }

    fsSync.mkdirSync(path.dirname(startupLauncher), { recursive: true });
    fsSync.writeFileSync(startupLauncher, vbsContent, "utf8");
    console.log(`[OK] Installed Windows user startup launcher -> ${startupLauncher}`);
    return;
  }

  if (process.platform === "linux") {
    const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
    fsSync.mkdirSync(unitDir, { recursive: true });
    const unitPath = path.join(unitDir, LINUX_SERVICE_NAME);
    const execArgs = opts.yolo ? "--daemon --yolo" : "--daemon";
    const unit = [
      "[Unit]",
      "Description=Personal Hexagonal AI Agent Harness",
      "After=network-online.target",
      "",
      "[Service]",
      `WorkingDirectory=${projectRoot}`,
      `ExecStart=${process.execPath} ${entryScript} ${execArgs}`,
      "Restart=always",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    fsSync.writeFileSync(unitPath, unit, "utf8");
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    execFileSync("systemctl", ["--user", "enable", LINUX_SERVICE_NAME], { stdio: "inherit" });
    console.log(`[OK] Installed systemd user unit ${unitPath}`);
    return;
  }

  if (process.platform === "darwin") {
    const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
    fsSync.mkdirSync(agentsDir, { recursive: true });
    const plistPath = path.join(agentsDir, `${MACOS_PLIST_LABEL}.plist`);
    const extraArgLines = opts.yolo ? ["    <string>--yolo</string>"] : [];
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${MACOS_PLIST_LABEL}</string>`,
      "  <key>ProgramArguments</key><array>",
      `    <string>${process.execPath}</string>`,
      `    <string>${entryScript}</string>`,
      "    <string>--daemon</string>",
      ...extraArgLines,
      "  </array>",
      `  <key>WorkingDirectory</key><string>${projectRoot}</string>`,
      "  <key>RunAtLoad</key><true/>",
      "  <key>KeepAlive</key><true/>",
      "</dict></plist>",
      "",
    ].join("\n");
    fsSync.writeFileSync(plistPath, plist, "utf8");
    execFileSync("launchctl", ["load", "-w", plistPath], { stdio: "inherit" });
    console.log(`[OK] Installed macOS LaunchAgent ${plistPath}`);
    return;
  }

  throw new Error(`Unsupported platform "${process.platform}" for daemon installation.`);
}

function uninstallDaemon(projectRoot: string, pidFilePath: string): void {
  stopDaemon(pidFilePath);

  if (process.platform === "win32") {
    for (const file of [
      getWindowsStartupScriptPath(),
      path.join(projectRoot, "data", "launch-daemon.vbs"),
    ]) {
      if (fsSync.existsSync(file)) {
        fsSync.unlinkSync(file);
      }
    }
    if (isWindowsAdminTaskInstalled()) {
      spawnSync("schtasks", ["/Delete", "/F", "/TN", WINDOWS_ADMIN_TASK_NAME], {
        stdio: "inherit",
      });
    }
    console.log("[OK] Removed Windows startup configuration.");
    return;
  }

  if (process.platform === "linux") {
    spawnSync("systemctl", ["--user", "disable", "--now", LINUX_SERVICE_NAME], { stdio: "inherit" });
    const unitPath = path.join(os.homedir(), ".config", "systemd", "user", LINUX_SERVICE_NAME);
    if (fsSync.existsSync(unitPath)) {
      fsSync.unlinkSync(unitPath);
    }
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    console.log(`[OK] Removed systemd user unit "${LINUX_SERVICE_NAME}".`);
    return;
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(
      os.homedir(),
      "Library",
      "LaunchAgents",
      `${MACOS_PLIST_LABEL}.plist`,
    );
    if (fsSync.existsSync(plistPath)) {
      spawnSync("launchctl", ["unload", "-w", plistPath], { stdio: "inherit" });
      fsSync.unlinkSync(plistPath);
    }
    console.log(`[OK] Removed macOS LaunchAgent "${MACOS_PLIST_LABEL}".`);
  }
}

function startDaemon(
  projectRoot: string,
  entryScript: string,
  pidFilePath: string,
  opts: { elevated: boolean; yolo: boolean },
): void {
  ensureBuilt(entryScript);

  const existingPid = readPidFile(pidFilePath);
  if (existingPid && isProcessAlive(existingPid)) {
    console.log(`[OK] Daemon is already running (PID ${existingPid}).`);
    return;
  }

  if (process.platform === "win32") {
    if (isWindowsAdminTaskInstalled()) {
      execFileSync("schtasks", ["/Run", "/TN", WINDOWS_ADMIN_TASK_NAME], { stdio: "inherit" });
      console.log(`[OK] Requested elevated task "${WINDOWS_ADMIN_TASK_NAME}" start.`);
      return;
    }

    const vbsPath = path.join(projectRoot, "data", "launch-daemon.vbs");
    if (!fsSync.existsSync(vbsPath)) {
      installDaemon(projectRoot, entryScript, opts);
    }
    execFileSync("wscript.exe", [vbsPath], { stdio: "ignore" });
    console.log("[OK] Daemon started in background via WScript.");
    return;
  }

  if (process.platform === "linux") {
    execFileSync("systemctl", ["--user", "start", LINUX_SERVICE_NAME], { stdio: "inherit" });
    return;
  }

  if (process.platform === "darwin") {
    execFileSync("launchctl", ["start", MACOS_PLIST_LABEL], { stdio: "inherit" });
  }
}

function stopDaemon(pidFilePath: string): void {
  const pid = readPidFile(pidFilePath);
  if (!pid || !isProcessAlive(pid)) {
    if (fsSync.existsSync(pidFilePath)) {
      fsSync.unlinkSync(pidFilePath);
    }
    console.log("[INFO] Daemon is not running.");
    return;
  }

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "inherit" });
  } else {
    process.kill(pid, "SIGTERM");
  }

  if (fsSync.existsSync(pidFilePath)) {
    fsSync.unlinkSync(pidFilePath);
  }
  console.log(`[OK] Stopped daemon (PID ${pid}).`);
}

function printStatus(pidFilePath: string, logFilePath: string): void {
  const pid = readPidFile(pidFilePath);
  const alive = pid !== null && isProcessAlive(pid);
  console.log(`Process: ${alive ? `RUNNING (PID ${pid})` : "STOPPED"}`);
  console.log(`Log file: ${logFilePath}`);

  if (process.platform === "win32") {
    const startupPath = getWindowsStartupScriptPath();
    const userInstalled = fsSync.existsSync(startupPath);
    const adminInstalled = isWindowsAdminTaskInstalled();
    console.log(`Startup launcher: ${userInstalled ? `INSTALLED (${startupPath})` : "NOT INSTALLED"}`);
    console.log(
      `Elevated task (${WINDOWS_ADMIN_TASK_NAME}): ${adminInstalled ? "INSTALLED" : "NOT INSTALLED"}`,
    );
  } else if (process.platform === "linux") {
    const q = spawnSync("systemctl", ["--user", "is-enabled", LINUX_SERVICE_NAME], {
      encoding: "utf8",
    });
    console.log(`Startup service (${LINUX_SERVICE_NAME}): ${q.stdout.trim() || "NOT INSTALLED"}`);
  }
}

function printLogs(logFilePath: string, maxLines = 60): void {
  if (!fsSync.existsSync(logFilePath)) {
    console.log(`No log file yet at ${logFilePath}`);
    return;
  }
  const lines = fsSync.readFileSync(logFilePath, "utf8").trimEnd().split(/\r?\n/);
  const tail = lines.slice(-maxLines);
  console.log(tail.join("\n"));
}

function escapeVbs(value: string): string {
  return value.replace(/"/g, '""');
}

main();
