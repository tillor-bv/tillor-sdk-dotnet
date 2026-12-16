// C# facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync } from "node:fs";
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

export function emit({ ops, root, target }) {
  const generatedDir = join(root, target.generatedDir);
  attachBuilders(ops, scan(generatedDir));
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
      if (k.query) args.push(`${k.query}? options = null`);
      args.push(`RequestOptions? request = null`, `CancellationToken cancellationToken = default`);
      const values = op.pathParams.length ? `new[] { ${op.pathParams.map(param).join(", ")} }` : "Array.Empty<string>()";
      const build = `(a, p) => new ${op.builder.fqn}(p, a)`;
      const bodyArg = k.hasBody ? (multipart ? "ClientContext.Multipart(body), " : "body, ") : "";
      const errorMap = `new Dictionary<string, ParsableFactory<IParsable>> { ${op.errors.map(([code, schema]) => `{ "${code}", global::${target.namespace}.Models.${schema}.CreateFromDiscriminatorValue }`).join(", ")} }`;
      const run = op.fileRedirect
        ? `(b, c, ct) => _ctx.FileAsync(b.To${pascal(op.httpMethod)}RequestInformation(${bodyArg}c), ${errorMap}, ct)`
        : `(b, c, ct) => b.${pascal(op.httpMethod)}Async(${bodyArg}c, ct)`;
      const q = k.query ? "options" : `(${query}?)null`;
      const names = methodNames(op);
      const doc = docLines(op);
      const summary = [`    /// <summary>`, ...(doc.length ? doc : [op.key]).map((l) => `    /// ${xml(l)}`.trimEnd()), `    /// </summary>`];
      if (op.deprecated) summary.push(`    [Obsolete("Deprecated in the Tillor API.")]`);
      if (op.paginated) {
        const item = itemType(generatedDir, target.namespace, k.returns);
        const generic = `<${op.builder.fqn}, ${query}, ${k.returns}, ${item}>`;
        L.push(``, ...summary, `    public Task<Page<${item}>> ${pascal(names.page)}Async(${args.join(", ")})`);
        L.push(`        => _ctx.PageAsync${generic}(Ops.${id}, ${values}, ${build}, ${run}, r => r.Items, r => r.Meta, ${q}, request, cancellationToken);`);
        L.push(``, ...summary, `    public IAsyncEnumerable<${item}> ${pascal(names.iterate)}Async(${args.join(", ")})`);
        L.push(`        => _ctx.IterateAsync${generic}(Ops.${id}, ${values}, ${build}, ${run}, r => r.Items, r => r.Meta, ${q}, request, cancellationToken);`);
      } else if (op.fileRedirect) {
        const fileSummary = [...summary.slice(0, summary.indexOf(`    /// </summary>`) + 1), `    /// <returns>The file the API redirects to. Credentials are not sent to its host.</returns>`, ...summary.slice(summary.indexOf(`    /// </summary>`) + 1)];
        L.push(``, ...fileSummary, `    public async Task<Stream> ${pascal(names.call)}Async(${args.join(", ")})`);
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
  return { "src/Tillor/Resources.g.cs": out };
}
