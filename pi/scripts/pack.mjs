import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

if (process.env.npm_lifecycle_event === "prepack") {
  throw new Error("Pack the Pi release with npm run pack:release. The source directory does not contain core/.");
}

const pi = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "delta-pi-package-"));
try {
  const tarball = pack();
  await testPackage(tarball);
  console.log("The packed Pi extension loaded outside the repository.");
  if (process.argv[2] !== "--test") {
    const release = join(pi, basename(tarball));
    copyFileSync(tarball, release);
    console.log(release);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function pack() {
  const staging = join(scratch, "release");
  mkdirSync(join(staging, "pi"), { recursive: true });
  cpSync(join(pi, "..", "core"), join(staging, "core"), {
    recursive: true,
    filter: (path) => !["node_modules", "package.json", "test"].includes(basename(path)),
  });
  cpSync(join(pi, "pi"), join(staging, "pi", "pi"), { recursive: true });
  const packageFiles = ["README.md", "CHANGELOG.md", "LICENSE", "skills"];
  for (const file of packageFiles) {
    cpSync(join(pi, file), join(staging, file), { recursive: true });
  }

  const manifest = JSON.parse(readFileSync(join(pi, "package.json"), "utf8"));
  delete manifest.devDependencies;
  delete manifest.scripts;
  manifest.files = ["core", "pi/pi", ...packageFiles];
  // Keep adapter imports identical in the checkout and in the installed package.
  manifest.pi.extensions = manifest.pi.extensions.map((entry) => `./pi/${entry.slice(2)}`);
  writeFileSync(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", scratch], staging));
  return join(scratch, packed.filename);
}

async function testPackage(tarball) {
  const { RpcClient } = await import("@earendil-works/pi-coding-agent");
  const installation = join(scratch, "installation");
  const agentDir = join(scratch, "agent");
  mkdirSync(installation);
  mkdirSync(agentDir);
  npm(
    ["install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
    installation,
  );

  const extension = join(installation, "node_modules", "@zed-industries", "delta-pi");
  assert.equal(readFileSync(join(extension, "CHANGELOG.md"), "utf8"), readFileSync(join(pi, "CHANGELOG.md"), "utf8"));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [extension] }));
  const client = new RpcClient({
    cliPath: fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))),
    cwd: installation,
    args: ["--no-session", "--no-mcp", "--offline"],
    env: { PI_CODING_AGENT_DIR: agentDir },
  });
  try {
    await client.start();
    const commands = await client.getCommands();
    assert(
      commands.some(({ name }) => name === "delta-share"),
      `Delta did not load from ${extension}`,
    );
    assert(
      commands.some(({ name }) => name === "skill:delta-threads"),
      "Pi did not discover the Delta skill",
    );
  } finally {
    await client.stop();
  }
}

function npm(args, cwd) {
  const cli = process.env.npm_execpath;
  if (!cli) throw new Error("Run this script through npm.");
  return execFileSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}
