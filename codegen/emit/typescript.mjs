// TypeScript facade: plain JSON in and out, typed from the spec. Kiota's fetch pipeline
// (kiota-http-fetchlibrary) carries the requests; no Kiota models reach the public API.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ref } from "../spec.mjs";
import { HEADER, checkNames, docLines, methodNames, pascal, resourceTree } from "./shared.mjs";

const RESERVED = new Set(["arguments", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "eval", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield", "body", "query", "request"]);
const safe = (name) => (RESERVED.has(name) ? `${name}Value` : name.replace(/[^A-Za-z0-9_$]/g, "_"));
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name) => (IDENT.test(name) ? name : JSON.stringify(name));
/** Names the SDK exports itself; a spec type with one of these names gets a `Body` suffix. */
const SDK_EXPORTS = new Set(["Tillor", "TillorOptions", "ScopeOptions", "Page", "PageIterator", "RequestOptions", "TillorError", "TillorApiError", "TillorConnectionError", "TillorConfigurationError", "FileInput", "BinaryInput", "AccessToken", "CredentialProvider", "Credentials", "Hooks", "RequestEvent", "ResponseEvent", "RetryEvent", "ErrorEvent", "RetryOptions", "TillorResources"]);

const typeName = (name) => {
  let n = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(n)) n = `_${n}`;
  return SDK_EXPORTS.has(n) ? `${n}Body` : n;
};

function doc(lines, indent) {
  const text = lines.filter((l) => l !== undefined && l !== null && l !== "");
  if (!text.length) return [];
  const body = text.flatMap((l) => String(l).split("\n")).map((l) => l.replace(/\*\//g, "*\\/"));
  if (body.length === 1) return [`${indent}/** ${body[0]} */`];
  return [`${indent}/**`, ...body.map((l) => `${indent} * ${l}`.trimEnd()), `${indent} */`];
}

/** JSON Schema → TypeScript type text. `binary` is how a `format: binary` string is typed. */
function makeTyper(spec) {
  const componentName = (r) => {
    const m = r.match(/^#\/components\/schemas\/(.+)$/);
    return m ? typeName(m[1].replace(/~1/g, "/").replace(/~0/g, "~")) : null;
  };
  const wrap = (t) => (/[|&]/.test(t) && !/^\{[\s\S]*\}$/.test(t) ? `(${t})` : t);
  const union = (parts) => {
    const uniq = [...new Set(parts)];
    if (uniq.includes("unknown")) return "unknown";
    return uniq.length ? uniq.join(" | ") : "never";
  };
  const isEmpty = (s) => s && typeof s === "object" && !Object.keys(s).length;
  function objectType(s, binary, indent) {
    const props = Object.entries(s.properties ?? {});
    const required = new Set(s.required ?? []);
    const ap = s.additionalProperties;
    const extra = ap === undefined || ap === true || isEmpty(ap) ? "unknown" : ap === false ? null : type(ap, binary, indent);
    if (!props.length) return extra ? `{ [key: string]: ${extra} }` : "Record<string, never>";
    const inner = `${indent}  `;
    const lines = ["{"];
    for (const [name, p] of props) {
      const resolved = p.$ref ? ref(spec, p) : p;
      lines.push(...doc([resolved?.description, resolved?.deprecated ? "@deprecated" : null], inner));
      lines.push(`${inner}${key(name)}${required.has(name) ? "" : "?"}: ${type(p, binary, inner)};`);
    }
    lines.push(`${indent}}`);
    const body = lines.join("\n");
    // Only an explicit additionalProperties schema widens an object that lists its properties.
    return ap && ap !== true && !isEmpty(ap) ? `${body} & { [key: string]: ${extra} }` : body;
  }
  function scalar(t, s, binary, indent) {
    switch (t) {
      case "string":
        return s.format === "binary" ? binary : "string";
      case "integer":
      case "number":
        return "number";
      case "boolean":
        return "boolean";
      case "null":
        return "null";
      case "array":
        return s.prefixItems ? `[${s.prefixItems.map((i) => type(i, binary, indent)).join(", ")}]` : `${wrap(type(s.items ?? {}, binary, indent))}[]`;
      case "object":
        return objectType(s, binary, indent);
      default:
        return "unknown";
    }
  }
  function type(s, binary = "string", indent = "") {
    if (s === true || s === undefined || s === null) return "unknown";
    if (s === false) return "never";
    if (s.$ref) return componentName(s.$ref) ?? type(ref(spec, s), binary, indent);
    if (s.not && Object.keys(s).length === 1) return "never";
    if (s.const !== undefined) return JSON.stringify(s.const);
    if (s.enum) return union(s.enum.map((v) => JSON.stringify(v)));
    if (s.anyOf || s.oneOf) return union((s.anyOf ?? s.oneOf).map((x) => type(x, binary, indent)));
    if (s.allOf) return s.allOf.map((x) => wrap(type(x, binary, indent))).join(" & ");
    let t;
    if (Array.isArray(s.type)) t = union(s.type.map((x) => scalar(x, s, binary, indent)));
    else if (s.type) t = scalar(s.type, s, binary, indent);
    else if (s.properties || s.additionalProperties) t = objectType(s, binary, indent);
    else return "unknown";
    return s.nullable ? union([t, "null"]) : t;
  }
  return { type };
}

export function emit({ ops, spec, root }) {
  const tree = resourceTree(ops);
  checkNames(tree);
  const { type } = makeTyper(spec);
  const isName = (t) => /^[A-Za-z_]\w*$/.test(t) && !["unknown", "never", "string", "number", "boolean", "null"].includes(t);

  // One type per component schema, then the per-operation query, body, response and item types.
  const typeLines = [`// ${HEADER}`, `/* eslint-disable */`, `import type { FileInput } from "./core/body.js";`, ``];
  const used = new Set();
  for (const [name, schema] of Object.entries(spec.components?.schemas ?? {})) {
    const id = typeName(name);
    used.add(id);
    typeLines.push(...doc([schema.description, schema.deprecated ? "@deprecated" : null], ""), `export type ${id} = ${type(schema)};`, ``);
  }
  const named = (wanted, text) => {
    if (isName(text)) return text;
    let id = wanted;
    for (let i = 2; used.has(id) || SDK_EXPORTS.has(id); i++) id = `${wanted}${i}`;
    used.add(id);
    typeLines.push(`export type ${id} = ${text};`, ``);
    return id;
  };

  const className = (node) => {
    const parts = [];
    for (let n = node; n?.name; n = n.parent) parts.unshift(pascal(n.name));
    return `${parts.join("")}Resource`;
  };

  const opTypes = (op) => {
    const raw = spec.paths[op.path][op.httpMethod];
    const prefix = `${op.resource.split(".").map(pascal).join("")}${pascal(op.name)}`;

    let query = null;
    let queryRequired = false;
    if (op.queryParams.length) {
      const lines = ["{"];
      for (const q of op.queryParams) {
        lines.push(...doc([q.description || q.schema?.description, q.schema?.deprecated ? "@deprecated" : null], "  "));
        lines.push(`  ${key(q.name)}${q.required ? "" : "?"}: ${type(q.schema, "string", "  ")};`);
        if (q.required) queryRequired = true;
      }
      lines.push("}");
      query = named(`${prefix}Query`, lines.join("\n"));
    }

    let body = null;
    let bodyKind = null;
    let bodyRequired = false;
    if (raw.requestBody) {
      const rb = ref(spec, raw.requestBody);
      bodyRequired = !!rb.required;
      const [media, content] = Object.entries(rb.content ?? {})[0] ?? [];
      if (media === "application/json") {
        bodyKind = "json";
        body = `T.${named(`${prefix}Body`, type(content.schema ?? {}))}`;
      } else if (media === "multipart/form-data") {
        bodyKind = "multipart";
        body = `T.${named(`${prefix}Body`, type(content.schema ?? {}, "FileInput | Blob"))}`;
      } else if (media) {
        bodyKind = "binary";
        body = "BinaryInput";
      }
      if (body === "T.unknown") body = "unknown";
    }

    let response = "void";
    let responseKind = "none";
    let item = null;
    const ok = Object.entries(raw.responses ?? {}).find(([c]) => /^2/.test(c));
    const okBody = ok ? ref(spec, ok[1]) : null;
    const media = Object.keys(okBody?.content ?? {});
    if (op.locationRedirect) {
      response = "string";
      responseKind = "location";
    } else if (op.fileRedirect || (media.length && !media.includes("application/json"))) {
      response = "ArrayBuffer";
      responseKind = "binary";
    } else if (media.length) {
      responseKind = "json";
      const s = okBody.content["application/json"].schema ?? {};
      const text = type(s);
      response = text === "unknown" ? "unknown" : `T.${named(`${prefix}Response`, text)}`;
      if (op.paginated) {
        const items = ref(spec, s)?.properties?.items;
        const itemText = items ? type(items.items ?? {}) : "unknown";
        item = itemText === "unknown" ? "unknown" : `T.${named(`${prefix}Item`, itemText)}`;
      }
    }
    return { query, queryRequired, body, bodyKind, bodyRequired, response, responseKind, item };
  };

  const opMeta = [];
  const classes = [];
  const emitNode = (node) => {
    const L = [`export class ${className(node)} {`, `  /** @internal */`, `  constructor(private readonly ctx: ClientContext) {}`];
    for (const [name, child] of node.children) {
      L.push(``, `  get ${name}(): ${className(child)} {`);
      L.push(`    return this.ctx.resource(${JSON.stringify(`${child.parent === tree ? "" : className(node) + "."}${name}`)}, () => new ${className(child)}(this.ctx));`);
      L.push(`  }`);
    }
    for (const op of node.ops) {
      const t = opTypes(op);
      const idx = opMeta.length;
      opMeta.push(
        `  { key: ${JSON.stringify(op.key)}, method: "${op.httpMethod.toUpperCase()}", path: ${JSON.stringify(op.path)}, orgScoped: ${op.orgScoped}, pathParams: ${JSON.stringify(op.pathParams)}, query: ${JSON.stringify(op.queryParams.map((q) => q.name))}, body: ${t.bodyKind ? JSON.stringify(t.bodyKind) : "null"}, response: "${t.responseKind}", idempotent: ${op.idempotent} },`,
      );
      const params = op.pathParams.map((p) => ({ text: `${safe(p)}: string`, required: true }));
      if (t.body) params.push({ name: "body", type: t.body, required: t.bodyRequired });
      if (t.query) params.push({ name: "query", type: `T.${t.query}`, required: t.queryRequired });
      // An optional parameter cannot come before a required one.
      for (let i = params.length - 2; i >= 0; i--) if (params[i + 1].required) params[i].required = true;
      const list = [...params.map((p) => p.text ?? `${p.name}${p.required ? "" : "?"}: ${p.type}`), `request?: RequestOptions`].join(", ");
      const values = `[${op.pathParams.map(safe).join(", ")}]`;
      const q = t.query ? "query" : "undefined";
      const b = t.body ? "body" : "undefined";
      const names = methodNames(op);
      const jsdoc = (extra = []) => {
        const all = [...docLines(op), ...extra];
        if (op.deprecated) all.push("@deprecated");
        return all.length ? [`  /**`, ...all.map((l) => `   * ${l}`.trimEnd()), `   */`] : [];
      };
      if (op.paginated) {
        L.push(``, ...jsdoc([`@returns One page; \`nextPage()\` fetches the next one.`]));
        L.push(`  ${names.page}(${list}): Promise<Page<${t.item}>> {`);
        L.push(`    return this.ctx.page(OPS[${idx}], ${values}, ${q}, ${b}, request);`, `  }`);
        L.push(``, ...jsdoc([`@returns Every item over all pages, fetched page by page as you iterate.`]));
        L.push(`  ${names.iterate}(${list}): PageIterator<${t.item}> {`);
        L.push(`    return this.ctx.iterate(OPS[${idx}], ${values}, ${q}, ${b}, request);`, `  }`);
      } else {
        L.push(``, ...jsdoc(op.fileRedirect ? [`@returns The file the API redirects to. Credentials are not sent to its host.`] : op.locationRedirect ? [`@returns The URL the API redirects to, to open in a browser. It is not fetched.`] : []));
        L.push(`  ${names.call}(${list}): Promise<${t.response}> {`);
        L.push(`    return this.ctx.send(OPS[${idx}], ${values}, ${q}, ${b}, request);`, `  }`);
      }
    }
    L.push(`}`);
    classes.push(L.join("\n"));
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

  const rootLines = [`export class TillorResources {`, `  /** @internal */`, `  constructor(protected readonly ctx: ClientContext) {}`];
  for (const [name, child] of tree.children) {
    rootLines.push(``, `  get ${name}(): ${className(child)} {`, `    return this.ctx.resource(${JSON.stringify(name)}, () => new ${className(child)}(this.ctx));`, `  }`);
  }
  rootLines.push(`}`);

  const resources = [
    `// ${HEADER}`,
    `/* eslint-disable */`,
    `import type { ClientContext, OperationMeta, Page, PageIterator, RequestOptions } from "./core/context.js";`,
    `import type { BinaryInput } from "./core/body.js";`,
    `import type * as T from "./types.js";`,
    ``,
    `const OPS: readonly OperationMeta[] = [`,
    ...opMeta,
    `];`,
    ``,
    rootLines.join("\n"),
    ``,
    classes.join("\n\n"),
    ``,
  ].join("\n");

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return {
    "src/types.ts": typeLines.join("\n"),
    "src/resources.ts": resources,
    "src/version.ts": `// ${HEADER}\nexport const SDK_NAME = ${JSON.stringify(pkg.name)};\nexport const SDK_VERSION = ${JSON.stringify(pkg.version)};\n`,
  };
}
