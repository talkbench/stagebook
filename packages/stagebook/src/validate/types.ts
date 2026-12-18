import type { SourceRange } from "./yamlPositionMap.js";

export interface Diagnostic {
  /** Stable rule id lets later passes replace diagnostics with better evidence. */
  code?: string;
  /** Relative import path when reporting an expanded issue in its defining file. */
  sourceFile?: string;
  message: string;
  severity: "error" | "warning";
  range: SourceRange | null;
}
