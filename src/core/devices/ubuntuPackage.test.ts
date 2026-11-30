import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { shellWord } from "./shellWord";
import {
  INSTALL_AS_ROOT,
  LINGER_OFF_LINE,
  STAGE_AS_ROOT,
  STAGE_DEB_LINE,
  STAGE_KEPT_LINE,
  STAGE_READY_LINE,
  STAGE_RECEIVED_LINE,
} from "./ubuntuPackage";

/** A real deb archive, with harmless data, for the installer boundary (INF-1571). */
function packageFile(at: string): string {
  const control = join(at, "control");
  const data = join(at, "data");
  mkdirSync(control);
  mkdirSync(data);
  writeFileSync(
    join(control, "control"),
    "Package: infinitary-test\nVersion: 1.0\nArchitecture: all\nMaintainer: Test <test@example.invalid>\nDescription: Installer boundary fixture\n",
  );
  writeFileSync(join(data, "payload"), "Infinitary installer boundary fixture\n");
  writeFileSync(join(at, "debian-binary"), "2.0\n");
  const options = { cwd: at, env: hostEnv() };
  execFileSync("tar", ["-czf", "control.tar.gz", "-C", control, "."], options);
  execFileSync("tar", ["-czf", "data.tar.gz", "-C", data, "."], options);
  execFileSync(
    "ar",
    ["-qcS", "infinitary.deb", "debian-binary", "control.tar.gz", "data.tar.gz"],
    options,
  );
  return join(at, "infinitary.deb");
}

/**
 * Run the production root script without elevating this test. Real copies and hashes;
 * apt records its input, and loginctl records its call. The live Ubuntu proof checks
 * the root/account permission boundary; here the shell owns ordering and cleanup.
 */
function installer(
  options: { swapAfterCheck?: boolean; aptExit?: number; lingerExit?: number } = {},
) {
  const at = scratchDir("infinitary-install-test-");
  const bin = join(at, "bin");
  mkdirSync(bin);
  const src = packageFile(at);
  // An account may make its received file writable by everyone before root copies it.
  chmodSync(src, 0o666);
  const original = readFileSync(src);
  const sum = createHash("sha256").update(original).digest("hex");
  const file = (name: string) => shellWord(join(at, name));
  const tool = (name: string, lines: string[]) =>
    writeFileSync(join(bin, name), ["#!/bin/sh", "set -eu", ...lines, ""].join("\n"), {
      mode: 0o755,
    });
  // Keep every test-owned folder under scratchDir, including root's staging directory.
  tool("mktemp", [
    `d="$(/usr/bin/mktemp -d ${file("root-XXXXXX")})"`,
    `printf '%s' "$d" > ${file("staged")}`,
    'printf "%s\\n" "$d"',
  ]);
  const statMode = process.platform === "darwin" ? "stat -f '%Lp'" : "stat -c '%a'";
  tool("chmod", [
    '/bin/chmod "$@"',
    'if [ -d "$2" ]; then',
    `  ${statMode} "$2"/* > ${file("exposed-modes")}`,
    "fi",
  ]);
  tool("sha256sum", [
    `cat > ${file("check")}`,
    process.platform === "darwin"
      ? `shasum -a 256 -c -s < ${file("check")}`
      : `/usr/bin/sha256sum -c --status < ${file("check")}`,
    ...(options.swapAfterCheck
      ? [`rm -f ${shellWord(src)}`, `printf 'replaced after verification\\n' > ${shellWord(src)}`]
      : []),
  ]);
  tool("apt-get", [
    `printf '%s\\n' "$@" > ${file("apt-args")}`,
    'for arg in "$@"; do deb="$arg"; done',
    `${statMode} "$(dirname "$deb")" "$deb" > ${file("modes")}`,
    `cp "$deb" ${file("installed.deb")}`,
    `exit ${options.aptExit ?? 0}`,
  ]);
  tool("loginctl", [`printf '%s\\n' "$@" > ${file("linger")}`, `exit ${options.lingerExit ?? 0}`]);
  return {
    at,
    src,
    original,
    run: () =>
      spawnSync("/bin/sh", ["-c", `umask 000\n${INSTALL_AS_ROOT}`, "firstmate", src, sum], {
        env: { ...hostEnv(), PATH: `${bin}:/usr/bin:/bin`, SUDO_USER: "sam" },
        encoding: "utf8",
      }),
    staged: () => readFileSync(join(at, "staged"), "utf8"),
  };
}

// INF-1571: address add/update must check and install the same root-owned copy,
// not a file the account can replace between sha256sum and apt-get.
describe("the Ubuntu address install's private copy", () => {
  it("installs the checked bytes even when the account replaces the received package after verification", () => {
    const at = installer({ swapAfterCheck: true });
    const ran = at.run();
    expect(ran.status, ran.stderr).toBe(0);
    expect(readFileSync(join(at.at, "installed.deb"))).toEqual(at.original);
    const args = readFileSync(join(at.at, "apt-args"), "utf8").trim().split("\n");
    expect(args.slice(0, -1)).toEqual(["install", "-y", "--allow-downgrades"]);
    expect(args.at(-1)).not.toBe(at.src);
    expect(readFileSync(join(at.at, "check"), "utf8")).toContain(`  ${args.at(-1)}\n`);
    const modes = readFileSync(join(at.at, "modes"), "utf8")
      .trim()
      .split("\n")
      .map((mode) => Number.parseInt(mode, 8));
    // Neither group nor other can write; apt's unprivileged reader can traverse and read.
    for (const mode of modes) expect(mode & 0o022).toBe(0);
    // The copy must already be protected when root first lets others enter its directory.
    const exposed = Number.parseInt(readFileSync(join(at.at, "exposed-modes"), "utf8"), 8);
    expect(exposed & 0o022).toBe(0);
    expect((modes[0] ?? 0) & 0o005).toBe(0o005);
    expect((modes[1] ?? 0) & 0o004).toBe(0o004);
    expect(existsSync(at.staged())).toBe(false);
    expect(existsSync(at.src)).toBe(false);
  });

  it("refuses a package changed before root copies it and removes the private copy", () => {
    const at = installer();
    writeFileSync(at.src, "replaced while sudo asked\n");
    expect(at.run().status).toBe(65);
    // A source could point at a root-only file: unverified contents must never become readable.
    expect(existsSync(join(at.at, "exposed-modes"))).toBe(false);
    expect(existsSync(join(at.at, "apt-args"))).toBe(false);
    expect(existsSync(join(at.at, "linger"))).toBe(false);
    expect(existsSync(at.staged())).toBe(false);
  });

  it("cleans the private directory when the received package disappeared before copying", () => {
    const at = installer();
    unlinkSync(at.src);
    expect(at.run().status).not.toBe(0);
    expect(existsSync(at.staged())).toBe(false);
    expect(existsSync(join(at.at, "apt-args"))).toBe(false);
  });

  it("keeps apt's failure and removes the private copy without turning on linger", () => {
    const at = installer({ aptExit: 100 });
    expect(at.run().status).toBe(100);
    expect(existsSync(at.staged())).toBe(false);
    expect(existsSync(join(at.at, "linger"))).toBe(false);
  });

  it("still reports missing systemd after a successful install and cleans both copies", () => {
    const at = installer({ lingerExit: 1 });
    const ran = at.run();
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe(LINGER_OFF_LINE);
    expect(readFileSync(join(at.at, "linger"), "utf8")).toBe("enable-linger\nsam\n");
    expect(existsSync(at.staged())).toBe(false);
    expect(existsSync(at.src)).toBe(false);
  });
});

/**
 * `STAGE_AS_ROOT` run as root would run it, over a pipe as this computer
 * writes it: `upTo` says where this computer stops writing and ends the
 * input. Root's staging folder is recorded by a stand-in `mktemp`, and the
 * account's cache, with files and an earlier staged folder of its own, is
 * the test's own.
 */
async function stage(
  upTo: "ready" | "half" | "received" | "install",
  options: {
    passwordLine?: boolean;
    rmFails?: "stage" | "install";
    aptExit?: number;
    lingerFails?: boolean;
  } = {},
) {
  const at = scratchDir("infinitary-stage-test-");
  const bin = join(at, "bin");
  mkdirSync(bin);
  const deb = readFileSync(packageFile(at));
  const sum = createHash("sha256").update(deb).digest("hex");
  const cache = join(at, "cache");
  mkdirSync(join(cache, "firstmate-earlier"), { recursive: true });
  writeFileSync(join(cache, "firstmate-earlier", "infinitary.deb"), "another installer");
  writeFileSync(join(cache, "notes"), "kept");
  const file = (name: string) => shellWord(join(at, name));
  const tool = (name: string, lines: string[]) =>
    writeFileSync(join(bin, name), ["#!/bin/sh", "set -eu", ...lines, ""].join("\n"), {
      mode: 0o755,
    });
  // Every folder made, root's staging one first, under this test's own folder.
  tool("mktemp", [
    `d="$(/usr/bin/mktemp -d ${file("root-XXXXXX")})"`,
    `printf '%s\\n' "$d" >> ${file("staged")}`,
    'printf "%s\\n" "$d"',
  ]);
  if (process.platform === "darwin")
    tool("sha256sum", [
      'if [ "$1" = -c ]; then exec shasum -a 256 -c -s; fi',
      'exec shasum -a 256 "$@"',
    ]);
  tool("apt-get", [
    'for arg in "$@"; do deb="$arg"; done',
    `cp "$deb" ${file("installed.deb")}`,
    `exit ${options.aptExit ?? 0}`,
  ]);
  tool("loginctl", [`exit ${options.lingerFails ? 1 : 0}`]);
  // Either root's staging folder, the first one made, cannot be removed, or
  // nothing the install's own step made or was given can: its folder, the
  // second one made, and the deb in the staging folder.
  if (options.rmFails)
    tool("rm", [
      `first="$(/usr/bin/sed -n 1p ${file("staged")})"`,
      `second="$(/usr/bin/sed -n 2p ${file("staged")})"`,
      options.rmFails === "stage"
        ? 'if [ "$2" = "$first" ]; then exit 1; fi'
        : 'case "$2" in "$second" | "$first/infinitary.deb") exit 1 ;; esac',
      'exec /bin/rm "$@"',
    ]);
  const child = spawn(
    "/bin/sh",
    ["-c", STAGE_AS_ROOT, "firstmate", String(deb.length), sum, INSTALL_AS_ROOT],
    {
      env: {
        ...hostEnv(),
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: at,
        XDG_CACHE_HOME: cache,
        SUDO_USER: "sam",
      },
    },
  );
  let stdout = "";
  const lines: string[] = [];
  let ended = false;
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", (code) => {
      ended = true;
      resolve(code);
    }),
  );
  // A failed check below still ends the step's input and waits for it to go.
  onTestFinished(async () => {
    child.stdin.end();
    if (!ended) child.kill("SIGKILL");
    await exited;
  });
  /** Waits for root's step to say `line`; it fails once the step ended, or after five seconds, without it. */
  const said = (line: string) =>
    new Promise<void>((resolve, reject) => {
      const until = Date.now() + 5_000;
      const look = () => {
        if (stdout.split("\n").includes(line)) resolve();
        else if (ended) reject(new Error(`The step ended without ${line}.`));
        else if (Date.now() > until) reject(new Error(`No ${line} within five seconds.`));
        else setTimeout(look, 10);
      };
      look();
    });
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.once("error", () => {
    ended = true;
  });
  if (options.passwordLine) child.stdin.write("the password sudo did not read\n");
  await said(STAGE_READY_LINE);
  // Root's staging folder is there, and holds nothing yet.
  const staged = readFileSync(join(at, "staged"), "utf8").trim();
  lines.push(...readdirSync(staged));
  if (upTo !== "ready") {
    child.stdin.write(`${STAGE_DEB_LINE}\n`);
    child.stdin.write(upTo === "half" ? deb.subarray(0, deb.length / 2) : deb);
    if (upTo !== "half") {
      await said(STAGE_RECEIVED_LINE);
      lines.push(...readdirSync(staged));
      if (upTo === "install") child.stdin.write("install\n");
    }
  }
  child.stdin.end();
  const status = await exited;
  return {
    status,
    stdout,
    deb,
    /** What root's staging folder held while it waited, as it waited. */
    held: lines,
    /** Every folder made there, root's staging one and the install's own, none of them left. */
    left: () =>
      readFileSync(join(at, "staged"), "utf8")
        .trim()
        .split("\n")
        .filter((dir) => existsSync(dir)),
    installed: () => readFileSync(join(at, "installed.deb")),
    wasInstalled: () => existsSync(join(at, "installed.deb")),
    cache: () =>
      readdirSync(cache, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => {
          const path = join(cache, name);
          return statSync(path).isDirectory()
            ? `${name}/`
            : `${name}: ${readFileSync(path, "utf8")}`;
        }),
  };
}

const CACHE_BEFORE = [
  "firstmate-earlier/",
  "firstmate-earlier/infinitary.deb: another installer",
  "notes: kept",
];

// INF-7713: a package sent to a computer that then needs no install is kept
// only by root's step, which removes it however it ends; the account's own
// files are never touched.
describe("root's step that receives the package", () => {
  it("installs the bytes sent only once told to, and removes its folder", async () => {
    const ran = await stage("install", { passwordLine: true });
    expect(ran.status).toBe(0);
    expect(ran.held).toEqual(["infinitary.deb"]);
    expect(ran.installed()).toEqual(ran.deb);
    expect(ran.left()).toEqual([]);
    expect(ran.cache()).toEqual(CACHE_BEFORE);
  });

  it.each([
    ["before anything was sent", "ready", 6],
    ["part way through the send", "half", 4],
    ["once it arrived whole", "received", 6],
  ] as const)("installs nothing and removes its folder when let go %s", async (_, upTo, code) => {
    const ran = await stage(upTo);
    expect(ran.status).toBe(code);
    expect(ran.wasInstalled()).toBe(false);
    expect(ran.left()).toEqual([]);
    expect(ran.cache()).toEqual(CACHE_BEFORE);
  });

  it.each([
    ["its staging folder once let go", "received", "stage", {}, 6, false, false],
    [
      "its staging folder after an install, keeping its exit",
      "install",
      "stage",
      {},
      0,
      true,
      false,
    ],
    [
      "the install's own after an install, keeping its exit",
      "install",
      "install",
      {},
      0,
      true,
      false,
    ],
    [
      "the install's own after an install that could not turn on linger",
      "install",
      "install",
      { lingerFails: true },
      0,
      true,
      true,
    ],
    [
      "the install's own after a failed install, keeping its exit",
      "install",
      "install",
      { aptExit: 100 },
      100,
      true,
      false,
    ],
  ] as const)(
    "says so when it could not remove %s",
    async (_, upTo, rmFails, more, code, installed, lingerSaid) => {
      const ran = await stage(upTo, { rmFails, ...more });
      const said = ran.stdout.split("\n");
      expect(ran.status).toBe(code);
      expect(ran.wasInstalled()).toBe(installed);
      // Only the one that could not be removed is left, and that is said.
      expect(ran.left()).toHaveLength(1);
      expect(said).toContain(STAGE_KEPT_LINE);
      expect(said.includes(LINGER_OFF_LINE)).toBe(lingerSaid);
    },
  );
});
