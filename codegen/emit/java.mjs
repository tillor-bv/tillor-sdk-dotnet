// Java facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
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


// ---- Query parameters: own classes per operation, typed from the spec, serialized by the runtime ----

const enumConstant = (value) => {
  if (/^[A-Z][A-Z0-9_]*$/.test(String(value))) return String(value);
  const parts = String(value).split(/[^A-Za-z0-9]+/).filter(Boolean);
  let name = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("") || "Empty";
  if (/^[0-9]/.test(name)) name = `_${name}`;
  return name;
};
const jstr = (v) => JSON.stringify(String(v));
const branchesOf = (schema) => {
  if (Array.isArray(schema.type)) return schema.type.map((t) => ({ ...schema, type: t }));
  const list = schema.anyOf ?? schema.oneOf;
  return list ? list.flatMap((b) => (b.anyOf || b.oneOf ? branchesOf(b) : [b])) : null;
};
const isNull = (s) => s.type === "null";
const stringish = (s) => !!s && (s.enum !== undefined || s.const !== undefined || (s.type === "string" && !s.format));

/** Human-readable shape of a query schema, for the field docs. */
function shape(schema) {
  const b = branchesOf(schema);
  if (b) return [...new Set(b.map(shape))].join(" | ");
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.type === "array") {
    const inner = shape(schema.items ?? {});
    return inner.includes("|") ? `(${inner})[]` : `${inner}[]`;
  }
  if (schema.type === "object" || schema.properties || schema.additionalProperties) {
    const keys = Object.keys(schema.properties ?? {});
    return keys.length ? `{${keys.join(", ")}}` : "{key: value}";
  }
  if (schema.type === "string" && schema.format === "date-time") return "date-time";
  return schema.type ?? "any";
}

/** Java type of one query parameter and the enum values worth a nested enum. */
function queryType(schema) {
  const branches = branchesOf(schema);
  if (branches) {
    const nonNull = branches.filter((b) => !isNull(b));
    const hasNull = nonNull.length !== branches.length;
    const values = [...new Set(branches.flatMap((b) => b.enum ?? (b.const !== undefined ? [b.const] : b.items?.enum ?? [])))];
    if (!hasNull && nonNull.length === 1) return queryType(nonNull[0]);
    if (!hasNull && nonNull.every(stringish)) {
      if (nonNull.some((b) => b.type === "string" && b.enum === undefined && b.const === undefined)) return { type: "String" };
      return { type: "@ENUM", values };
    }
    const scalars = nonNull.filter((b) => b.type !== "array");
    const arrays = nonNull.filter((b) => b.type === "array");
    if (!hasNull && scalars.length && arrays.length === 1 && scalars.length + 1 === nonNull.length) {
      const item = queryType(scalars.length === 1 ? scalars[0] : { anyOf: scalars });
      const arrItem = queryType(arrays[0].items ?? {});
      if (item.type === arrItem.type && item.type !== "Object" && item.type !== "eu.tillor.sdk.Filter") {
        return { type: `java.util.List<${item.type}>`, values: [...new Set([...(item.values ?? []), ...(arrItem.values ?? [])])] };
      }
    }
    return { type: "eu.tillor.sdk.Filter", values: values.filter((v) => typeof v === "string") };
  }
  if (schema.enum) return schema.enum.every((v) => typeof v === "string") ? { type: "@ENUM", values: schema.enum } : { type: "Object" };
  if (schema.const !== undefined) return { type: typeof schema.const === "string" ? "String" : "Object" };
  switch (schema.type) {
    case "array": {
      const item = queryType(schema.items ?? {});
      return { type: `java.util.List<${item.type === "eu.tillor.sdk.Filter" ? "Object" : item.type}>`, values: item.values };
    }
    case "object":
      return { type: "java.util.Map<String, Object>" };
    case "string":
      return { type: schema.format === "date-time" ? "java.time.OffsetDateTime" : "String" };
    case "integer":
      return { type: schema.format === "int32" ? "Integer" : schema.format === "int64" ? "Long" : "Integer" };
    case "number":
      return { type: "Double" };
    case "boolean":
      return { type: "Boolean" };
    default:
      return schema.properties || schema.additionalProperties ? { type: "java.util.Map<String, Object>" } : { type: "Object" };
  }
}

function queryClass(op) {
  const name = `${pascal(op.name)}Query`;
  const used = new Set();
  const fields = op.queryParams.map((p) => {
    let field = safe(p.name.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : "")));
    if (/^[0-9]/.test(field)) field = `_${field}`;
    while (used.has(field)) field += "_";
    used.add(field);
    const t = queryType(p.schema);
    let enumName = t.values?.length ? pascal(field) : null;
    if (enumName && (JAVA_LANG.has(enumName) || ["Override", "Filter", "List", "Map", name].includes(enumName))) enumName += "Value";
    const type = t.type === "@ENUM" ? enumName : t.type.replace("@ENUM", enumName);
    return { p, field, type: t.type === "@ENUM" && !enumName ? "String" : type, enumName, values: t.values ?? [] };
  });
  const L = [``, `    /** Query parameters of {@code ${op.key}}. Unset fields are not sent. */`, `    public static final class ${name} implements eu.tillor.sdk.internal.TillorQuery {`];
  for (const f of fields) {
    const esc = (l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "&#64;").replace(/\*\//g, "*&#47;");
    const doc = [...(f.p.description ? f.p.description.split("\n").map(esc) : []), `Accepts: ${esc(shape(f.p.schema))}.`];
    if (f.type === "eu.tillor.sdk.Filter") doc.push(`Build it with {@link eu.tillor.sdk.Filter}${f.enumName ? `; the values are in {@link ${f.enumName}}` : ""}.`);
    else if (f.enumName) doc.push(`The values are in {@link ${f.enumName}}.`);
    L.push(`        /**`, ...doc.map((l) => `         * ${l}`.trimEnd()), `         */`, `        public ${f.type} ${f.field};`);
  }
  for (const f of fields.filter((f) => f.enumName)) {
    L.push(``, `        /** Values the API accepts for {@code ${f.p.name}}. */`, `        public enum ${f.enumName} implements com.microsoft.kiota.serialization.ValuedEnum {`);
    const seen = new Set();
    const consts = f.values.map((v) => {
      let c = enumConstant(v);
      while (seen.has(c)) c += "_";
      seen.add(c);
      return `            ${c}(${jstr(v)})`;
    });
    L.push(`${consts.join(",\n")};`, ``, `            private final String value;`, ``, `            ${f.enumName}(String value) {`, `                this.value = value;`, `            }`, ``, `            @Override`, `            public String getValue() {`, `                return value;`, `            }`, `        }`);
  }
  L.push(``, `        @Override`, `        public java.util.LinkedHashMap<String, Object> toQueryMap() {`, `            java.util.LinkedHashMap<String, Object> query = new java.util.LinkedHashMap<>();`);
  for (const f of fields) L.push(`            query.put(${jstr(f.p.name)}, ${f.field});`);
  L.push(`            return query;`, `        }`, `    }`);
  return { name, lines: L };
}

// ---- Free-form JSON: Kiota's UntypedNode becomes plain Java values (Map, List, String, Number, Boolean, null) ----

function nativeJson(generatedDir, root) {
  const out = {};
  const J = "eu.tillor.sdk.internal.Json";
  for (const file of walkFiles(generatedDir, ".java")) {
    if (file.text.includes("extends BaseRequestBuilder")) continue;
    let text = file.text;
    const fields = [...text.matchAll(/private UntypedNode (\w+);/g)].map((m) => m[1]);
    const holder = text.includes("implements AdditionalDataHolder");
    if (!fields.length && !holder) continue;
    text = text.replace(/private UntypedNode (\w+);/g, "private Object $1;");
    text = text.replace(/public UntypedNode get(\w+)\(\)/g, "public Object get$1()");
    text = text.replace(/final UntypedNode value\)/g, "final Object value)");
    text = text.replace(/@return a \{@link UntypedNode\}/g, "@return a {@link Object}: a Map, List, String, Number, Boolean or null");
    text = text.replace(/this\.set(\w+)\(n\.getObjectValue\(UntypedNode::createFromDiscriminatorValue\)\)/g, `this.set$1(${J}.toNative(n.getObjectValue(UntypedNode::createFromDiscriminatorValue)))`);
    for (const f of fields) {
      const getter = `get${f[0].toUpperCase()}${f.slice(1)}`;
      text = text.split(`writer.writeObjectValue("`).map((part, i) => (i === 0 ? part : part.replace(new RegExp(`^([^"]+)", this\\.${getter}\\(\\)\\);`), `$1", ${J}.toNode(this.${getter}()));`))).join(`writer.writeObjectValue("`);
    }
    if (holder) {
      text = text.replace(/return this\.additionalData;/g, `return ${J}.nativeValues(this.additionalData);`);
      text = text.replace(/writer\.writeAdditionalData\(this\.getAdditionalData\(\)\);/g, `writer.writeAdditionalData(${J}.nodeValues(this.getAdditionalData()));`);
    }
    if (text !== file.text) out[relative(root, file.path)] = text;
  }
  return out;
}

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
      const untyped = (t) => t === "com.microsoft.kiota.serialization.UntypedNode";
      const query = op.queryParams.length ? queryClass(op) : null;
      if (query) L.push(...query.lines);
      const pathArgs = op.pathParams.map((p) => `String ${safe(p)}`);
      const bodyArg = k.hasBody ? [`${multipart ? "java.util.Map<String, ?>" : untyped(k.body) ? "Object" : k.body} body`] : [];
      const queryArg = query ? [`Consumer<${query.name}> options`] : [];
      const callArgs = (withQuery, withRequest) =>
        [...op.pathParams.map(safe), ...(k.hasBody ? ["body"] : []), ...(query ? [withQuery ? "options" : "null"] : []), withRequest ? "request" : "null"].join(", ");
      const values = `new String[] {${op.pathParams.map(safe).join(", ")}}`;
      const build = `(a, p) -> new ${op.builder.fqn}(p, a)`;
      const kiotaBody = k.hasBody ? (multipart ? "ClientContext.multipart(body), " : untyped(k.body) ? "eu.tillor.sdk.internal.Json.toNode(body), " : "body, ") : "";
      const configure = `rc -> c.accept(rc)`;
      const errorMap = `ClientContext.errors(${op.errors.map(([code, schema]) => `"${code}", (com.microsoft.kiota.serialization.ParsableFactory<?>) ${target.namespace}.models.${schema}::createFromDiscriminatorValue`).join(", ")})`;
      const call = op.fileRedirect
        ? `(b, c) -> ctx.file(b.to${pascal(op.httpMethod)}RequestInformation(${kiotaBody}${configure}), ${errorMap})`
        : op.locationRedirect
        ? `(b, c) -> ctx.location(b.to${pascal(op.httpMethod)}RequestInformation(${kiotaBody}${configure}), ${errorMap})`
        : untyped(k.returns)
        ? `(b, c) -> eu.tillor.sdk.internal.Json.toNative(b.${op.httpMethod}(${kiotaBody}${configure}))`
        : k.returns
        ? `(b, c) -> b.${op.httpMethod}(${kiotaBody}${configure})`
        : `(b, c) -> { b.${op.httpMethod}(${kiotaBody}${configure}); return null; }`;
      const q = query ? `ClientContext.query(new ${query.name}(), options)` : "null";
      const names = methodNames(op);
      const doc = docLines(op);
      const full = [...pathArgs, ...bodyArg, ...queryArg, "RequestOptions request"].join(", ");
      const overloads = (name, ret, body) => {
        const out = [];
        const fileDoc = op.fileRedirect
          ? [...doc, "@return The file the API redirects to. Credentials are not sent to its host."]
          : op.locationRedirect
          ? [...doc, "@return The URL the API redirects to, to open in a browser. It is not fetched."]
          : doc;
        out.push(``, ...javadoc(fileDoc), ...(op.deprecated ? [`    @Deprecated`] : []), `    public ${ret} ${safe(name)}(${full}) {`, `        ${body}`, `    }`);
        if (query) {
          out.push(``, ...javadoc(doc), `    public ${ret} ${safe(name)}(${[...pathArgs, ...bodyArg, ...queryArg].join(", ")}) {`, `        ${ret === "void" ? "" : "return "}${safe(name)}(${callArgs(true, false)});`, `    }`);
        }
        out.push(``, ...javadoc(doc), `    public ${ret} ${safe(name)}(${[...pathArgs, ...bodyArg].join(", ")}) {`, `        ${ret === "void" ? "" : "return "}${safe(name)}(${callArgs(false, false)});`, `    }`);
        return out;
      };
      if (op.paginated) {
        const item = itemType(generatedDir, target.namespace, k.returns);
        const tail = `${values}, ${build}, ${call}, r -> r.getItems(), r -> r.getMeta(), ${q}, request);`;
        L.push(...overloads(names.page, `eu.tillor.sdk.Page<${item}>`, `return ctx.page(Ops.${id}, ${tail}`));
        L.push(...overloads(names.iterate, `eu.tillor.sdk.PageIterable<${item}>`, `return ctx.iterate(Ops.${id}, ${tail}`));
      } else {
        const ret = op.fileRedirect ? "java.io.InputStream" : op.locationRedirect ? "String" : untyped(k.returns) ? "Object" : k.returns ?? "void";
        L.push(...overloads(names.call, ret, `${ret !== "void" ? "return " : ""}ctx.send(Ops.${id}, ${values}, ${build}, ${call}, ${q}, request);`));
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
  Object.assign(files, nativeJson(generatedDir, root));
  files[`${dir}/Ops.java`] = [`// ${HEADER}`, `package ${pkg};`, ``, `import eu.tillor.sdk.internal.ClientContext;`, ``, `final class Ops {`, `    private Ops() {}`, ``, ...metas, `}`, ``].join("\n");
  return files;
}
