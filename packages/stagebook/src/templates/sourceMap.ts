/** A source path is relative to the unexpanded document that owns it. */
export interface SourceLocation {
  file?: string;
  /** A composite value can only be attributed to the invocation. */
  approximate?: boolean;
  path: PropertyKey[];
}

/**
 * Parallel tree for one expansion. Unchanged descendants inherit the parent's
 * source prefix. Keep this separate from values: substitutions clone JSON,
 * and two identical values may have completely different origins.
 */
export class ExpansionSourceMap {
  private children = new Map<PropertyKey, ExpansionSourceMap>();
  private definitions: Map<string, SourceLocation>;

  constructor(
    public location: SourceLocation = { path: [] },
    definitions = new Map<string, SourceLocation>(),
  ) {
    this.definitions = definitions;
  }

  registerTemplates(templates: unknown[], file?: string) {
    templates.forEach((template, index) => {
      if (
        template &&
        typeof template === "object" &&
        "name" in template &&
        typeof template.name === "string"
      ) {
        this.definitions.set(template.name, {
          file,
          path: ["templates", index, "content"],
        });
      }
    });
  }

  definition(name: string, index: number) {
    return new ExpansionSourceMap(
      this.definitions.get(name) ?? { path: ["templates", index, "content"] },
      this.definitions,
    );
  }

  child(key: PropertyKey): ExpansionSourceMap {
    let node = this.children.get(key);
    if (!node) {
      node = new ExpansionSourceMap(
        {
          file: this.location.file,
          path: [...this.location.path, key],
        },
        this.definitions,
      );
      this.children.set(key, node);
    }
    return node;
  }

  resolve(path: PropertyKey[]): SourceLocation {
    return path.reduce<ExpansionSourceMap>((node, key) => node.child(key), this)
      .location;
  }

  empty() {
    return new ExpansionSourceMap(this.location, this.definitions);
  }

  // Each invocation must be independently mutable on subsequent expansion passes.
  copy(): ExpansionSourceMap {
    const copy = this.empty();
    for (const [key, child] of this.children) copy.set(key, child.copy());
    return copy;
  }

  set(key: PropertyKey, node: ExpansionSourceMap) {
    this.children.set(key, node);
  }

  replace(node: ExpansionSourceMap) {
    this.location = node.location;
    this.children = node.children;
  }

  /** Follow whole-value substitutions (including arrays and objects). */
  substitute(
    content: unknown,
    key: string,
    fieldSource: ExpansionSourceMap,
    invocation: ExpansionSourceMap,
  ) {
    if (typeof content === "string") {
      const placeholder = "${" + key + "}";
      if (content.includes(placeholder)) {
        // A composite string can have several authors. Anchor it at the call.
        const origin =
          content === placeholder
            ? fieldSource
            : new ExpansionSourceMap(
                { ...invocation.location, approximate: true },
                this.definitions,
              );
        this.replace(origin.copy());
      }
    } else if (content && typeof content === "object") {
      for (const [segment, value] of Object.entries(content)) {
        if (typeof value !== "string" && (!value || typeof value !== "object"))
          continue;
        this.child(
          Array.isArray(content) ? Number(segment) : segment,
        ).substitute(value, key, fieldSource, invocation);
      }
    }
  }
}
