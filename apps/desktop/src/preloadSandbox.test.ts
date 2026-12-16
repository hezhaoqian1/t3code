// @effect-diagnostics nodeBuiltinImport:off - reads the preload sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FD_CONNECTOR_DISPLAY_NAMES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { PRELOAD_CONNECTOR_DISPLAY_NAMES } from "./connectors/ConnectorPreloadCodec.ts";

const IMPORT_PATTERN =
  /^\s*(?:import|export)\s+(type\s+)?(?:([\s\S]*?)\s+from\s+)?["']([^"']+)["'];?/gm;

/** Packages each preload file needs at runtime, following relative imports. */
function runtimePackages(entry: string, seen = new Set<string>()): Set<string> {
  const packages = new Set<string>();
  if (seen.has(entry)) return packages;
  seen.add(entry);
  const source = NodeFS.readFileSync(entry, "utf8");
  for (const match of source.matchAll(IMPORT_PATTERN)) {
    const [, typeOnly, clause = "", specifier = ""] = match;
    if (typeOnly) continue;
    const named = /^\{([\s\S]*)\}$/.exec(clause.trim());
    if (
      named &&
      named[1]!
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .every((part) => part.startsWith("type "))
    ) {
      continue;
    }
    if (specifier.startsWith(".")) {
      for (const nested of runtimePackages(
        NodePath.resolve(NodePath.dirname(entry), specifier),
        seen,
      )) {
        packages.add(nested);
      }
    } else {
      packages.add(specifier);
    }
  }
  return packages;
}

describe("sandboxed preload", () => {
  it("requires nothing but electron at runtime", () => {
    // A sandboxed preload cannot load other packages: one runtime import of
    // @t3tools/contracts (which pulls in Effect) leaves window.desktopBridge
    // undefined and the app stuck on its error screen.
    const entry = NodePath.join(import.meta.dirname, "preload.ts");
    expect([...runtimePackages(entry)]).toEqual(["electron"]);
  });

  it("names connectors exactly as the contracts do", () => {
    expect(PRELOAD_CONNECTOR_DISPLAY_NAMES).toEqual(FD_CONNECTOR_DISPLAY_NAMES);
  });
});
