import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

declare const __REKIX_BUILD_VERSION__: string | undefined;

export const REKIX_NAME = "rekix-mcp";

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Normalize a `git describe --tags --always --dirty` string into strict SemVer 2.0.0.
 * Examples:
 * - `v0.3.3` -> `0.3.3`
 * - `v0.3.3-dirty` -> `0.3.3+dirty`
 * - `v0.3.3-12-gc3a965a` -> `0.3.3-dev.12+gc3a965a`
 * - `v0.3.3-12-gc3a965a-dirty` -> `0.3.3-dev.12+gc3a965a.dirty`
 * - `v0.4.0-rc.1-5-g1a2b3c4` -> `0.4.0-rc.1.dev.5+g1a2b3c4`
 * - `c3a965a` (shallow / no tags) -> `0.0.0-dev+gc3a965a`
 */
export function formatGitDescribeVersion(rawDescribe: string): string | null {
  let s = rawDescribe.trim();
  if (!s) return null;

  let isDirty = false;
  if (s.endsWith("-dirty")) {
    isDirty = true;
    s = s.slice(0, -"-dirty".length);
  }
  if (!s) return null;

  // Case 1: <tag>-<ahead>-g<sha>
  const aheadMatch = /^v?(.+)-(\d+)-g([0-9a-f]{7,40})$/i.exec(s);
  if (aheadMatch) {
    const rawBase = aheadMatch[1] as string;
    const aheadNum = Number.parseInt(aheadMatch[2] as string, 10);
    const sha = (aheadMatch[3] as string).toLowerCase();
    if (!Number.isFinite(aheadNum) || aheadNum < 0) return null;
    if (!SEMVER_RE.test(rawBase)) return null;

    const plusIdx = rawBase.indexOf("+");
    const coreAndPre = plusIdx >= 0 ? rawBase.slice(0, plusIdx) : rawBase;
    const existingBuild = plusIdx >= 0 ? rawBase.slice(plusIdx + 1) : "";

    const preSep = coreAndPre.includes("-") ? "." : "-";
    const buildParts = [existingBuild, `g${sha}`, isDirty ? "dirty" : ""].filter((p) => p.length > 0);
    const candidate = `${coreAndPre}${preSep}dev.${aheadNum}+${buildParts.join(".")}`;
    return SEMVER_RE.test(candidate) ? candidate : null;
  }

  // Case 2: Exact SemVer tag (with optional leading "v")
  const exactTag = s.startsWith("v") ? s.slice(1) : s;
  if (SEMVER_RE.test(exactTag)) {
    if (!isDirty) return exactTag;
    const candidate = exactTag.includes("+") ? `${exactTag}.dirty` : `${exactTag}+dirty`;
    return SEMVER_RE.test(candidate) ? candidate : null;
  }

  // Case 3: Commit hash only (shallow clone or repo with no tags)
  if (/^[0-9a-f]{7,40}$/i.test(s)) {
    const sha = s.toLowerCase();
    const candidate = `0.0.0-dev+g${sha}${isDirty ? ".dirty" : ""}`;
    return SEMVER_RE.test(candidate) ? candidate : null;
  }

  return null;
}

export function normalizeSemver(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  return SEMVER_RE.test(normalized) ? normalized : null;
}

function readGitDescribe(): string | null {
  try {
    const proc = Bun.spawnSync(["git", "describe", "--tags", "--always", "--dirty"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return null;
    const out = Buffer.from(proc.stdout).toString("utf8").trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function readPackageJsonVersion(): string | null {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? normalizeSemver(parsed.version) : null;
  } catch {
    return null;
  }
}

export interface ResolveVersionOptions {
  buildVersion?: string;
  envVersion?: string;
  gitDescribe?: () => string | null;
  pkgVersion?: () => string | null;
}

export function resolveVersion(opts?: ResolveVersionOptions): string {
  const baked =
    opts !== undefined && "buildVersion" in opts
      ? opts.buildVersion
      : typeof __REKIX_BUILD_VERSION__ === "string"
        ? __REKIX_BUILD_VERSION__
        : undefined;
  const validBaked = normalizeSemver(baked);
  if (validBaked) return validBaked;

  const envRaw =
    opts !== undefined && "envVersion" in opts ? opts.envVersion : process.env["REKIX_VERSION"];
  const validEnv = normalizeSemver(envRaw);
  if (validEnv) return validEnv;

  const describeFn = opts?.gitDescribe ?? readGitDescribe;
  const rawDescribe = describeFn();
  if (rawDescribe) {
    const formatted = formatGitDescribeVersion(rawDescribe);
    if (formatted) return formatted;
  }

  const pkgFn = opts?.pkgVersion ?? readPackageJsonVersion;
  const validPkg = normalizeSemver(pkgFn());
  if (validPkg) return validPkg;

  return "0.0.0-unknown";
}

export const REKIX_VERSION: string = resolveVersion();
