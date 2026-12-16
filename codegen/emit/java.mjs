// Java facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HEADER, attachBuilders, checkNames, docLines, methodNames, parseUriTemplate, pascal, resourceTree, walkFiles } from "./shared.mjs";

const JAVA_LANG = new Set(["String", "Boolean", "Integer", "Long", "Double", "Float", "Object", "Void", "Byte", "Short"]);
const KEYWORDS = new Set(["abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const", "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float", "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native", "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp", "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void", "volatile", "while", "var", "record", "yield", "body", "options", "request"]);
const safe = (n) => (KEYWORDS.has(n) ? `${n}Value` : n.replace(/[^A-Za-z0-9_]/g, "_"));

function context(text) {
  const pkg = text.match(/^package ([\w.]+);/m)?.[1];
  const imports = new Map([...text.matchAll(/^import ([\w.]+);/gm)].map((m) => [m[1].split(".").pop(), m[1]]));
  const outer = text.match(/^public (?:class|interface|enum) (\w+)/m)?.[1];
  const inner = new Set([...text.matchAll(/^    public (?:static )?(?:class|interface|enum) (\w+)/gm)].map((m) => m[1]));
  const resolve = (t) => {
    const generic = t.match(/^([\w.]+)<(.+)>$/);
    if (generic) return `${resolve(generic[1])}<${generic[2].split(/,\s*/).map(resolve).join(", ")}>`;
    if (t.includes(".")) return t;
    if (inner.has(t)) return `${pkg}.${outer}.${t}`;
    if (imports.has(t)) return imports.get(t);
    if (JAVA_LANG.has(t) || t === "void") return t;
    return `${pkg}.${t}`;
  };
  return { pkg, resolve };
}

function scan(dir) {
  const builders = [];
  for (const file of walkFiles(dir, ".java")) {
    if (!file.text.includes("extends BaseRequestBuilder")) continue;
    const { pkg, resolve } = context(file.text);
    const name = file.text.match(/public class (\w+) extends BaseRequestBuilder/)?.[1];
    const template = file.text.match(/super\(requestAdapter, "([^"]+)", pathParameters\)/)?.[1];
    if (!pkg || !name || !template) continue;
    const methods = {};
    const re = /public ([\w.<>, ]+?) (get|post|put|patch|delete|head)\((?:@jakarta\.annotation\.Nonnull final ([\w.<>]+) body, )?@jakarta\.annotation\.Nullable final java\.util\.function\.Consumer<(\w+)RequestConfiguration> requestConfiguration\)/g;
    for (const m of file.text.matchAll(re)) {
      const verb = m[2];
      const queryClass = `${m[4]}QueryParameters`;
      const q = file.text.match(new RegExp(`public class ${queryClass} implements QueryParameters \\{([\\s\\S]*?)\\n    \\}`));
      methods[verb] = {
        returns: m[1] === "void" ? null : resolve(m[1]),
        body: m[3] ? resolve(m[3]) : null,
        hasBody: !!m[3],
        query: q ? `${pkg}.${name}.${queryClass}` : null,
        pageType: q?.[1].match(/public (\w+) page;/)?.[1] ?? null,
      };
    }
    builders.push({ name, fqn: `${pkg}.${name}`, file: file.path, methods, ...parseUriTemplate(template) });
  }
  return builders;
}

function itemType(generatedDir, namespace, responseType) {
  const rel = responseType.replace(`${namespace}.`, "").split(".");
  const file = join(generatedDir, ...rel) + ".java";
  if (!existsSync(file)) throw new Error(`model file for ${responseType} not found at ${file}`);
  const text = readFileSync(file, "utf8");
  const m = text.match(/public java\.util\.List<(\w+)> getItems\(\)/);
  if (!m) throw new Error(`${responseType} has no getItems()`);
  return context(text).resolve(m[1]);
}

const javadoc = (lines, indent = "    ") =>
  lines.length ? [`${indent}/**`, ...lines.map((l) => `${indent} * ${l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "&#64;")}`.trimEnd()), `${indent} */`] : [];

export function emit({ ops, root, target }) {
  const generatedDir = join(root, target.generatedDir);
  attachBuilders(ops, scan(generatedDir));
  const tree = resourceTree(ops);
  checkNames(tree);

  const pkg = "eu.tillor.sdk.resources";
  const dir = "src/main/java/eu/tillor/sdk/resources";
  const files = {};
  const metas = [];
  const className = (node) => {
    const parts = [];
    for (let n = node; n?.name; n = n.parent) parts.unshift(pascal(n.name));
    return `${parts.join("")}Resource`;
  };
  const accessor = (name, child) => [
    `    /** The ${name} resource. */`,
    `    public ${className(child)} ${safe(name)}() {`,
    `        return ctx.resource("${className(child)}", ${className(child)}::new);`,
    `    }`,
  ];

  const emitNode = (node) => {
    const L = [`// ${HEADER}`, `package ${pkg};`, ``, `import eu.tillor.sdk.RequestOptions;`, `import eu.tillor.sdk.internal.ClientContext;`, `import java.util.function.Consumer;`, ``];
    L.push(`/** The ${node.name} resource. */`, `@SuppressWarnings({"unused", "deprecation"})`, `public final class ${className(node)} {`, `    private final ClientContext ctx;`, ``, `    ${className(node)}(ClientContext ctx) {`, `        this.ctx = ctx;`, `    }`);
    for (const [name, child] of node.children) L.push(``, ...accessor(name, child));
    for (const op of node.ops) {
      const k = op.kiota;
      const id = `O${metas.length}`;
      metas.push(
        `    static final ClientContext.Operation ${id} = new ClientContext.Operation(${JSON.stringify(op.key)}, "${op.httpMethod.toUpperCase()}", ${op.orgScoped}, ${op.idempotent}, new String[] {${op.pathParams.map((p) => JSON.stringify(op.placeholder[p])).join(", ")}}, ${op.orgScoped ? JSON.stringify(op.placeholder.organizationId) : "null"});`,
      );
      const multipart = op.bodyMediaType === "multipart/form-data";
      const pathArgs = op.pathParams.map((p) => `String ${safe(p)}`);
      const bodyArg = k.hasBody ? [`${multipart ? "java.util.Map<String, ?>" : k.body} body`] : [];
      const queryArg = k.query ? [`Consumer<${k.query}> options`] : [];
      const callArgs = (withQuery, withRequest) =>
        [...op.pathParams.map(safe), ...(k.hasBody ? ["body"] : []), ...(k.query ? [withQuery ? "options" : "null"] : []), withRequest ? "request" : "null"].join(", ");
      const values = `new String[] {${op.pathParams.map(safe).join(", ")}}`;
      const build = `(a, p) -> new ${op.builder.fqn}(p, a)`;
      const kiotaBody = k.hasBody ? (multipart ? "ClientContext.multipart(body), " : "body, ") : "";
      const pageSet = k.pageType === "Integer" || !k.pageType ? "page" : k.pageType === "Double" ? "page.doubleValue()" : k.pageType === "Long" ? "page.longValue()" : "page";
      const configure = k.query
        ? `rc -> { c.accept(rc); if (options != null) options.accept(rc.queryParameters);${op.paginated ? ` if (page != null) rc.queryParameters.page = ${pageSet};` : ""} }`
        : `rc -> c.accept(rc)`;
      const errorMap = `ClientContext.errors(${op.errors.map(([code, schema]) => `"${code}", (com.microsoft.kiota.serialization.ParsableFactory<?>) ${target.namespace}.models.${schema}::createFromDiscriminatorValue`).join(", ")})`;
      const call = op.fileRedirect
        ? `(b, c, page) -> ctx.file(b.to${pascal(op.httpMethod)}RequestInformation(${kiotaBody}${configure}), ${errorMap})`
        : k.returns
        ? `(b, c, page) -> b.${op.httpMethod}(${kiotaBody}${configure})`
        : `(b, c, page) -> { b.${op.httpMethod}(${kiotaBody}${configure}); return null; }`;
      const names = methodNames(op);
      const doc = docLines(op);
      const full = [...pathArgs, ...bodyArg, ...queryArg, "RequestOptions request"].join(", ");
      const overloads = (name, ret, body) => {
        const out = [];
        const fileDoc = op.fileRedirect ? [...doc, "@return The file the API redirects to. Credentials are not sent to its host."] : doc;
        out.push(``, ...javadoc(fileDoc), ...(op.deprecated ? [`    @Deprecated`] : []), `    public ${ret} ${safe(name)}(${full}) {`, `        ${body}`, `    }`);
        if (k.query) {
          out.push(``, ...javadoc(doc), `    public ${ret} ${safe(name)}(${[...pathArgs, ...bodyArg, ...queryArg].join(", ")}) {`, `        ${ret === "void" ? "" : "return "}${safe(name)}(${callArgs(true, false)});`, `    }`);
        }
        out.push(``, ...javadoc(doc), `    public ${ret} ${safe(name)}(${[...pathArgs, ...bodyArg].join(", ")}) {`, `        ${ret === "void" ? "" : "return "}${safe(name)}(${callArgs(false, false)});`, `    }`);
        return out;
      };
      if (op.paginated) {
        const item = itemType(generatedDir, target.namespace, k.returns);
        const tail = `${values}, ${build}, ${call}, r -> r.getItems(), r -> r.getMeta(), request);`;
        L.push(...overloads(names.page, `eu.tillor.sdk.Page<${item}>`, `return ctx.page(Ops.${id}, ${tail}`));
        L.push(...overloads(names.iterate, `eu.tillor.sdk.PageIterable<${item}>`, `return ctx.iterate(Ops.${id}, ${tail}`));
      } else {
        const ret = op.fileRedirect ? "java.io.InputStream" : k.returns ?? "void";
        L.push(...overloads(names.call, ret, `${ret !== "void" ? "return " : ""}ctx.send(Ops.${id}, ${values}, ${build}, ${call}, request);`));
      }
    }
    L.push(`}`, ``);
    files[`${dir}/${className(node)}.java`] = L.join("\n");
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

  files[`${dir}/TillorResources.java`] = [
    `// ${HEADER}`,
    `package ${pkg};`,
    ``,
    `import eu.tillor.sdk.internal.ClientContext;`,
    ``,
    `/** Every resource of the Tillor API; {@link eu.tillor.sdk.Tillor} extends it. */`,
    `public abstract class TillorResources {`,
    `    protected final ClientContext ctx;`,
    ``,
    `    protected TillorResources(ClientContext ctx) {`,
    `        this.ctx = ctx;`,
    `    }`,
    ...[...tree.children].flatMap(([name, child]) => ["", ...accessor(name, child)]),
    `}`,
    ``,
  ].join("\n");
  files[`${dir}/Ops.java`] = [`// ${HEADER}`, `package ${pkg};`, ``, `import eu.tillor.sdk.internal.ClientContext;`, ``, `final class Ops {`, `    private Ops() {}`, ``, ...metas, `}`, ``].join("\n");
  return files;
}
