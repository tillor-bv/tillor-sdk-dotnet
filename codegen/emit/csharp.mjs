// C# facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HEADER, attachBuilders, checkNames, docLines, methodNames, parseUriTemplate, pascal, resourceTree, walkFiles } from "./shared.mjs";

const VALUE_TYPES = new Set(["bool", "int", "long", "double", "float", "decimal", "byte", "sbyte", "short", "Guid", "DateTimeOffset", "TimeSpan", "Date", "Time"]);

function scan(dir) {
  const builders = [];
  for (const file of walkFiles(dir, ".cs")) {
    if (!file.text.includes(": BaseRequestBuilder")) continue;
    const ns = file.text.match(/^namespace ([\w.]+)/m)?.[1];
    const name = file.text.match(/public partial class (\w+) : BaseRequestBuilder/)?.[1];
    const template = file.text.match(/: base\(requestAdapter, "([^"]+)", pathParameters\)/)?.[1];
    if (!ns || !name || !template) continue;
    const methods = {};
    const re = /public async Task(?:<(.+?)>)? (Get|Post|Put|Patch|Delete|Head)Async\((?:(\S+) body, )?Action<RequestConfiguration<(\S+?)>>\? requestConfiguration = default, CancellationToken cancellationToken = default\)/g;
    for (const m of file.text.matchAll(re)) {
      const verb = m[2].toLowerCase();
      if (methods[verb]) continue;
      methods[verb] = {
        returns: m[1] ? m[1].replace(/\?$/, "") : null,
        body: m[3] ?? null,
        query: m[4] === "DefaultQueryParameters" ? null : m[4],
        hasBody: !!m[3],
      };
    }
    builders.push({ name, fqn: `global::${ns}.${name}`, file: file.path, methods, ...parseUriTemplate(template) });
  }
  return builders;
}

/** The element type of a paged response's `Items` list, read from the Kiota model file. */
function itemType(generatedDir, namespace, responseType) {
  const rel = responseType.replace(/^global::/, "").replace(`${namespace}.`, "").split(".");
  const file = join(generatedDir, ...rel) + ".cs";
  if (!existsSync(file)) throw new Error(`model file for ${responseType} not found at ${file}`);
  const m = readFileSync(file, "utf8").match(/public List<(\S+?)>\? Items \{ get; set; \}/);
  if (!m) throw new Error(`${responseType} has no Items list`);
  return m[1];
}

const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const KEYWORDS = new Set(["abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked", "class", "const", "continue", "decimal", "default", "delegate", "do", "double", "else", "enum", "event", "explicit", "extern", "false", "finally", "fixed", "float", "for", "foreach", "goto", "if", "implicit", "in", "int", "interface", "internal", "is", "lock", "long", "namespace", "new", "null", "object", "operator", "out", "override", "params", "private", "protected", "public", "readonly", "ref", "return", "sbyte", "sealed", "short", "sizeof", "stackalloc", "static", "string", "struct", "switch", "this", "throw", "true", "try", "typeof", "uint", "ulong", "unchecked", "unsafe", "ushort", "using", "virtual", "void", "volatile", "while", "body", "options", "request", "cancellationToken"]);
const param = (n) => (KEYWORDS.has(n) ? `@${n}` : n.replace(/[^A-Za-z0-9_]/g, "_"));


/** C# type of a query parameter; unions and nullable values go through the runtime's Filter. */
function queryType(s) {
  const branches = s.anyOf ?? s.oneOf;
  if (branches) {
    const real = branches.filter((b) => b.type !== "null");
    return real.length === 1 && real.length === branches.length ? queryType(real[0]) : "Filter?";
  }
  let t = s.type;
  if (Array.isArray(t)) {
    if (t.includes("null")) return "Filter?";
    t = t[0];
  }
  if (s.enum || s.const !== undefined) return s.enum?.every((v) => typeof v === "number") ? "double?" : "string?";
  switch (t) {
    case "boolean": return "bool?";
    case "integer": return s.format === "int64" ? "long?" : "int?";
    case "number": return "double?";
    case "string": return s.format === "date-time" ? "DateTimeOffset?" : "string?";
    case "array": {
      const item = queryType(s.items ?? {}).replace(/\?$/, "");
      return `IEnumerable<${item === "object" ? "object?" : item}>?`;
    }
    case "object": return "IDictionary<string, object?>?";
    default: return s.properties || s.additionalProperties ? "IDictionary<string, object?>?" : "object?";
  }
}

/** The accepted shape of a schema in TypeScript-like notation, for the docs. */
function shape(s, depth = 0) {
  const branches = s.anyOf ?? s.oneOf;
  if (branches) return [...new Set(branches.map((b) => shape(b, depth)))].join(" | ");
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  const t = Array.isArray(s.type) ? s.type : [s.type];
  const one = (type) => {
    switch (type) {
      case "array": return `${/\|/.test(shape(s.items ?? {}, depth)) ? `(${shape(s.items ?? {}, depth)})` : shape(s.items ?? {}, depth)}[]`;
      case "object": {
        if (depth > 1) return "object";
        const props = Object.entries(s.properties ?? {}).map(([k, v]) => `${k}?: ${shape(v, depth + 1)}`);
        if (s.additionalProperties !== undefined && s.additionalProperties !== false) props.push(`[key: string]: ${s.additionalProperties === true ? "any" : shape(s.additionalProperties, depth + 1) || "any"}`);
        return `{${props.join(", ")}}`;
      }
      case "string": return s.format === "date-time" ? "date-time" : "string";
      case undefined: return s.properties || s.additionalProperties ? one("object") : "any";
      default: return type;
    }
  };
  return t.map(one).join(" | ");
}

const propName = (name) => {
  const p = pascal(name.replace(/[^A-Za-z0-9]+/g, " ").trim().replace(/ (\w)/g, (_, c) => c.toUpperCase()));
  return /^[0-9]/.test(p) ? `_${p}` : p;
};

/**
 * Free-form JSON in the Kiota models (UntypedNode, or a model that is only a map) becomes a JsonElement,
 * read and written through TillorJson. Idempotent: a rewritten file has nothing left to match.
 */
function nativeJson(generatedDir, namespace) {
  const files = [...walkFiles(generatedDir, ".cs")];
  const pureMaps = new Set();
  for (const f of files) {
    if (!f.text.includes("IAdditionalDataHolder, IParsable")) continue;
    if (!/GetFieldDeserializers\(\)\s*\{\s*return new Dictionary<string, Action<IParseNode>>\s*\{\s*\};/.test(f.text)) continue;
    const name = f.text.match(/public partial class (\w+) : IAdditionalDataHolder, IParsable/)?.[1];
    const ns = f.text.match(/^namespace ([\w.]+)/m)?.[1];
    if (name && ns) pureMaps.add(`global::${ns}.${name}`);
  }
  let count = 0;
  const element = "global::System.Text.Json.JsonElement";
  for (const f of files) {
    let text = f.text;
    const props = new Map();
    text = text.replace(/\{ "([^"]+)", n => \{ (\w+) = n\.GetObjectValue<([\w.:]+)>\(\3\.CreateFromDiscriminatorValue\); \} \},/g, (all, key, prop, type) => {
      if (type !== "UntypedNode" && !pureMaps.has(type)) return all;
      props.set(prop, type);
      return `{ "${key}", n => { ${prop} = global::Tillor.TillorJson.ToElement(n.GetObjectValue<UntypedNode>(UntypedNode.CreateFromDiscriminatorValue)); } },`;
    });
    if (!props.size) continue;
    for (const [prop, type] of props) {
      const t = type.replace(/[.]/g, "\\.");
      text = text.replace(new RegExp(`writer\\.WriteObjectValue<${t}>\\("([^"]+)", ${prop}\\);`, "g"), `writer.WriteObjectValue<UntypedNode>("$1", global::Tillor.TillorJson.ToNode(${prop}));`);
      text = text.replace(new RegExp(`public ${t}\\?? ${prop} \\{ get; set; \\}`, "g"), `public ${element}? ${prop} { get; set; }`);
      count++;
    }
    writeFileSync(f.path, text);
  }
  return count;
}

/** Kiota's typed query enums (`GetIncludeQueryParameterType`), by parameter name, read from the builder file. */
const enumCache = new Map();
function kiotaQueryEnums(generatedDir, namespace, builderFile) {
  const text = readFileSync(builderFile, "utf8");
  const out = new Map();
  for (const m of text.matchAll(/\[QueryParameter\("([^"]+)"\)\]\s*public (global::[\w.]+)(\[\])?\? \w+ \{ get; set; \}/g)) {
    const [, name, type, array] = m;
    if (out.has(name)) continue;
    if (!enumCache.has(type)) {
      const file = join(generatedDir, ...type.replace("global::", "").replace(`${namespace}.`, "").split(".")) + ".cs";
      enumCache.set(type, existsSync(file) && /public enum \w+/.test(readFileSync(file, "utf8")));
    }
    if (enumCache.get(type)) out.set(name, `${type}${array ?? ""}?`);
  }
  return out;
}

function queryClassSource(name, op, enums = new Map()) {
  const L = [`/// <summary>Query parameters of <c>${op.key}</c>.</summary>`, `public sealed class ${name} : ITillorQuery`, `{`];
  const used = new Set();
  const entries = [];
  for (const p of op.queryParams) {
    let prop = propName(p.name);
    while (used.has(prop) || prop === name) prop += "_";
    used.add(prop);
    const type = enums.get(p.name) ?? queryType(p.schema);
    const doc = [...(p.description ? p.description.split("\n") : []), `Accepts: ${shape(p.schema)}.`];
    L.push(`    /// <summary>`, ...doc.map((l) => `    /// ${xml(l)}`.trimEnd()), `    /// </summary>`, `    public ${type} ${prop} { get; set; }`, ``);
    entries.push(`        yield return new(${JSON.stringify(p.name)}, ${prop});`);
  }
  L.push(`    IEnumerable<KeyValuePair<string, object?>> ITillorQuery.Parameters()`, `    {`, ...entries, `    }`, `}`);
  return L.join("\n");
}

export function emit({ ops, root, target }) {
  const generatedDir = join(root, target.generatedDir);
  attachBuilders(ops, scan(generatedDir));
  nativeJson(generatedDir, target.namespace);
  const queries = [];
  const tree = resourceTree(ops);
  checkNames(tree);

  const metas = [];
  const className = (node) => {
    const parts = [];
    for (let n = node; n?.name; n = n.parent) parts.unshift(pascal(n.name));
    return `${parts.join("")}Resource`;
  };
  const classes = [];

  const emitNode = (node) => {
    const L = [];
    L.push(`/// <summary>The ${node.name} resource.</summary>`);
    L.push(`public sealed partial class ${className(node)}`, `{`, `    private readonly ClientContext _ctx;`, ``, `    internal ${className(node)}(ClientContext ctx) => _ctx = ctx;`);
    for (const [name, child] of node.children) {
      L.push(``, `    /// <summary>The ${name} resource.</summary>`, `    public ${className(child)} ${pascal(name)} => _ctx.Resource("${className(child)}", c => new ${className(child)}(c));`);
    }
    for (const op of node.ops) {
      const k = op.kiota;
      const id = `O${metas.length}`;
      metas.push(
        `    internal static readonly OperationMeta ${id} = new(${JSON.stringify(op.key)}, "${op.httpMethod.toUpperCase()}", ${op.orgScoped}, ${op.idempotent}, new string[] { ${op.pathParams.map((p) => JSON.stringify(op.placeholder[p])).join(", ")} }, ${op.orgScoped ? JSON.stringify(op.placeholder.organizationId) : "null"});`,
      );
      const args = op.pathParams.map((p) => `string ${param(p)}`);
      const multipart = op.bodyMediaType === "multipart/form-data";
      if (k.hasBody) args.push(`${multipart ? "MultipartInput" : k.body} body`);
      const query = k.query ?? "Microsoft.Kiota.Abstractions.DefaultQueryParameters";
      const queryClass = op.queryParams.length ? `${className(node).replace(/Resource$/, "")}${pascal(op.name)}Query` : null;
      if (queryClass) {
        queries.push(queryClassSource(queryClass, op, kiotaQueryEnums(generatedDir, target.namespace, op.builder.file)));
        args.push(`global::Tillor.Queries.${queryClass}? options = null`);
      }
      args.push(`RequestOptions? request = null`, `CancellationToken cancellationToken = default`);
      const values = op.pathParams.length ? `new[] { ${op.pathParams.map(param).join(", ")} }` : "Array.Empty<string>()";
      const build = `(a, p) => new ${op.builder.fqn}(p, a)`;
      const bodyArg = k.hasBody ? (multipart ? "ClientContext.Multipart(body), " : "body, ") : "";
      const errorMap = `new Dictionary<string, ParsableFactory<IParsable>> { ${op.errors.map(([code, schema]) => `{ "${code}", global::${target.namespace}.Models.${schema}.CreateFromDiscriminatorValue }`).join(", ")} }`;
      const run = op.fileRedirect
        ? `(b, c, ct) => _ctx.FileAsync(b.To${pascal(op.httpMethod)}RequestInformation(${bodyArg}c), ${errorMap}, ct)`
        : op.locationRedirect
          ? `(b, c, ct) => _ctx.LocationAsync(b.To${pascal(op.httpMethod)}RequestInformation(${bodyArg}c), ${errorMap}, ct)`
          : `(b, c, ct) => b.${pascal(op.httpMethod)}Async(${bodyArg}c, ct)`;
      const q = `(${query}?)null, ${queryClass ? "options" : "null"}`;
      const names = methodNames(op);
      const doc = docLines(op);
      const summary = [`    /// <summary>`, ...(doc.length ? doc : [op.key]).map((l) => `    /// ${xml(l)}`.trimEnd()), `    /// </summary>`];
      if (op.deprecated) summary.push(`    [Obsolete("Deprecated in the Tillor API.")]`);
      if (op.paginated) {
        const item = itemType(generatedDir, target.namespace, k.returns);
        const generic = `<${op.builder.fqn}, ${query}, global::Tillor.Queries.${queryClass}, ${k.returns}, ${item}>`;
        L.push(``, ...summary, `    public Task<Page<${item}>> ${pascal(names.page)}Async(${args.join(", ")})`);
        L.push(`        => _ctx.PageAsync${generic}(Ops.${id}, ${values}, ${build}, ${run}, r => r.Items, r => r.Meta, ${queryClass ? "options" : "null"}, request, cancellationToken);`);
        L.push(``, ...summary, `    public IAsyncEnumerable<${item}> ${pascal(names.iterate)}Async(${args.join(", ")})`);
        L.push(`        => _ctx.IterateAsync${generic}(Ops.${id}, ${values}, ${build}, ${run}, r => r.Items, r => r.Meta, ${queryClass ? "options" : "null"}, request, cancellationToken);`);
      } else if (op.fileRedirect || op.locationRedirect) {
        const returns = op.fileRedirect ? "The file the API redirects to. Credentials are not sent to its host." : "The URL the API redirects to, to open in a browser. It is not fetched.";
        const fileSummary = [...summary.slice(0, summary.indexOf(`    /// </summary>`) + 1), `    /// <returns>${returns}</returns>`, ...summary.slice(summary.indexOf(`    /// </summary>`) + 1)];
        L.push(``, ...fileSummary, `    public async Task<${op.fileRedirect ? "Stream" : "string"}> ${pascal(names.call)}Async(${args.join(", ")})`);
        L.push(`        => (await _ctx.SendAsync(Ops.${id}, ${values}, ${build}, ${run}, ${q}, request, cancellationToken).ConfigureAwait(false))!;`);
      } else if (k.returns) {
        const valueType = VALUE_TYPES.has(k.returns);
        const ret = valueType ? `${k.returns}?` : k.returns;
        L.push(``, ...summary, `    public async Task<${ret}> ${pascal(names.call)}Async(${args.join(", ")})`);
        L.push(`        => (await _ctx.SendAsync(Ops.${id}, ${values}, ${build}, ${run}, ${q}, request, cancellationToken).ConfigureAwait(false))${valueType ? "" : "!"};`);
      } else {
        L.push(``, ...summary, `    public Task ${pascal(names.call)}Async(${args.join(", ")})`);
        L.push(`        => _ctx.SendAsync(Ops.${id}, ${values}, ${build}, ${run}, ${q}, request, cancellationToken);`);
      }
    }
    L.push(`}`);
    classes.push(L.join("\n"));
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

  const rootProps = [...tree.children].map(
    ([name, child]) => `    /// <summary>The ${name} resource.</summary>\n    public ${className(child)} ${pascal(name)} => _ctx.Resource("${className(child)}", c => new ${className(child)}(c));`,
  );

  const out = [
    `// <auto-generated>${HEADER}</auto-generated>`,
    `#nullable enable`,
    `#pragma warning disable CS0618`,
    `using System;`,
    `using System.Collections.Generic;`,
    `using System.IO;`,
    `using System.Threading;`,
    `using Microsoft.Kiota.Abstractions;`,
    `using Microsoft.Kiota.Abstractions.Serialization;`,
    `using System.Threading.Tasks;`,
    `using Tillor.Resources;`,
    ``,
    `namespace Tillor`,
    `{`,
    `    public sealed partial class TillorClient`,
    `    {`,
    rootProps.map((p) => p.replace(/^/gm, "    ")).join("\n\n"),
    `    }`,
    `}`,
    ``,
    `namespace Tillor.Resources`,
    `{`,
    `internal static class Ops`,
    `{`,
    ...metas,
    `}`,
    ``,
    classes.join("\n\n"),
    `}`,
    ``,
  ].join("\n");
  const queriesOut = [
    `// <auto-generated>${HEADER}</auto-generated>`,
    `#nullable enable`,
    `using System;`,
    `using System.Collections.Generic;`,
    ``,
    `namespace Tillor.Queries;`,
    ``,
    queries.join("\n\n"),
    ``,
  ].join("\n");
  return { "src/Tillor/Resources.g.cs": out, "src/Tillor/Queries.g.cs": queriesOut };
}
