import { describe, expect, test } from "bun:test";
import {
  REKIX_VERSION,
  SEMVER_RE,
  formatGitDescribeVersion,
  normalizeSemver,
  resolveVersion,
} from "../src/version.js";

describe("dynamic versioning", () => {
  test("formatGitDescribeVersion normalizes tags, dev commits, prereleases, dirty trees, and shallow hashes", () => {
    expect(formatGitDescribeVersion("v0.3.3")).toBe("0.3.3");
    expect(formatGitDescribeVersion("0.3.3")).toBe("0.3.3");
    expect(formatGitDescribeVersion("v0.3.3-dirty")).toBe("0.3.3+dirty");
    expect(formatGitDescribeVersion("v0.3.3-12-gc3a965a")).toBe("0.3.3-dev.12+gc3a965a");
    expect(formatGitDescribeVersion("v0.3.3-12-gc3a965a-dirty")).toBe("0.3.3-dev.12+gc3a965a.dirty");
    expect(formatGitDescribeVersion("v0.4.0-rc.1")).toBe("0.4.0-rc.1");
    expect(formatGitDescribeVersion("v0.4.0-rc.1-dirty")).toBe("0.4.0-rc.1+dirty");
    expect(formatGitDescribeVersion("v0.4.0-rc.1-5-g1a2b3c4")).toBe("0.4.0-rc.1.dev.5+g1a2b3c4");
    expect(formatGitDescribeVersion("v0.4.0-rc.1-5-g1a2b3c4-dirty")).toBe("0.4.0-rc.1.dev.5+g1a2b3c4.dirty");
    expect(formatGitDescribeVersion("c3a965a")).toBe("0.0.0-dev+gc3a965a");
    expect(formatGitDescribeVersion("c3a965a-dirty")).toBe("0.0.0-dev+gc3a965a.dirty");
    expect(formatGitDescribeVersion("")).toBeNull();
    expect(formatGitDescribeVersion("   ")).toBeNull();
    expect(formatGitDescribeVersion("not-a-tag")).toBeNull();
  });

  test("normalizeSemver strips optional v prefix and rejects invalid strings", () => {
    expect(normalizeSemver("v1.2.3")).toBe("1.2.3");
    expect(normalizeSemver("1.2.3-beta.1+exp.sha.5114f85")).toBe("1.2.3-beta.1+exp.sha.5114f85");
    expect(normalizeSemver("01.2.3")).toBeNull();
    expect(normalizeSemver("")).toBeNull();
    expect(normalizeSemver(undefined)).toBeNull();
  });

  test("resolveVersion follows baked > env > git describe > package.json > unknown priority", () => {
    expect(
      resolveVersion({
        buildVersion: "0.9.0",
        envVersion: "0.8.0",
        gitDescribe: () => "v0.7.0",
        pkgVersion: () => "0.6.0",
      }),
    ).toBe("0.9.0");

    expect(
      resolveVersion({
        buildVersion: undefined,
        envVersion: "v0.8.0",
        gitDescribe: () => "v0.7.0",
        pkgVersion: () => "0.6.0",
      }),
    ).toBe("0.8.0");

    expect(
      resolveVersion({
        buildVersion: undefined,
        envVersion: undefined,
        gitDescribe: () => "v0.3.3-4-gabcd123-dirty",
        pkgVersion: () => "0.0.0-development",
      }),
    ).toBe("0.3.3-dev.4+gabcd123.dirty");

    expect(
      resolveVersion({
        buildVersion: undefined,
        envVersion: undefined,
        gitDescribe: () => null,
        pkgVersion: () => "0.0.0-development",
      }),
    ).toBe("0.0.0-development");

    expect(
      resolveVersion({
        buildVersion: undefined,
        envVersion: undefined,
        gitDescribe: () => null,
        pkgVersion: () => null,
      }),
    ).toBe("0.0.0-unknown");
  });

  test("resolveVersion reads REKIX_VERSION env when partial opts omits envVersion", () => {
    const prev = process.env["REKIX_VERSION"];
    process.env["REKIX_VERSION"] = "0.4.0-rc.1";
    try {
      expect(
        resolveVersion({
          buildVersion: undefined,
          gitDescribe: () => "v0.3.3-dirty",
        }),
      ).toBe("0.4.0-rc.1");
    } finally {
      if (prev === undefined) delete process.env["REKIX_VERSION"];
      else process.env["REKIX_VERSION"] = prev;
    }
  });

  test("REKIX_VERSION is a valid SemVer 2.0.0 string", () => {
    expect(SEMVER_RE.test(REKIX_VERSION)).toBe(true);
  });
});
