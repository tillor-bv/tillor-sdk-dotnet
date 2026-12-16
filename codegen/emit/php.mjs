// PHP facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { HEADER, attachBuilders, checkNames, docLines, methodNames, parseUriTemplate, pascal, resourceTree, walkFiles } from "./shared.mjs";

const PRIMITIVES = new Set(["string", "int", "float", "bool", "void", "mixed", "array"]);
// Method names PHP rejects or the base class needs.
const safeMethod = (n) => (["__get", "__construct", "__isset"].includes(n) ? `${n}Op` : n);
const safeVar = (n) => (["this", "body", "query", "request"].includes(n) ? `${n}Value` : n.replace(/[^A-Za-z0-9_]/g, "_"));

function context(text) {
  const ns = text.match(/^namespace ([\w\\]+);/m)?.[1];
  const uses = new Map(
    [...text.matchAll(/^use ([\w\\]+)(?: as (\w+))?;/gm)].map((m) => [m[2] ?? m[1].split("\\").pop(), m[1]]),
  );
  const resolve = (t) => {
    if (PRIMITIVES.has(t) || t === "null") return t;
    if (t.startsWith("\\")) return t.slice(1);
    if (uses.has(t)) return uses.get(t);
    return `${ns}\\${t}`;
  };
  return { ns, resolve };
}

function scan(dir) {
  const builders = [];
  for (const file of walkFiles(dir, ".php")) {
    if (!file.text.includes("extends BaseRequestBuilder")) continue;
    const { ns, resolve } = context(file.text);
    const name = file.text.match(/class (\w+) extends BaseRequestBuilder/)?.[1];
    const template = file.text.match(/parent::__construct\(\$requestAdapter, \[\], '([^']+)'\)/)?.[1];
    if (!ns || !name || !template) continue;
    const methods = {};
    const re = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*public function (get|post|put|patch|delete|head)\((?:([\w\\]+) \$body, )?\?(\w+) \$requestConfiguration = null\): Promise/g;
    for (const m of file.text.matchAll(re)) {
      const ret = m[1].match(/@return Promise<(.+)\|null>/)?.[1] ?? "void";
      const config = m[4];
      const queryClass = config.replace(/RequestConfiguration$/, "QueryParameters");
      const queryFile = join(dirname(file.path), `${queryClass}.php`);
      methods[m[2]] = {
        returns: phpType(ret, resolve),
        body: m[3] ? resolve(m[3]) : null,
        config: `${ns}\\${config}`,
        query: existsSync(queryFile) ? `${ns}\\${queryClass}` : null,
        queryFile: existsSync(queryFile) ? queryFile : null,
      };
    }
    builders.push({ name, fqn: `${ns}\\${name}`, file: file.path, methods, ...parseUriTemplate(template) });
  }
  return builders;
}

/** A docblock type with every class name made fully qualified. */
function phpType(type, resolve) {
  if (type === "void") return null;
  return type.replace(/[\\\w]+/g, (t) => (PRIMITIVES.has(t) || t === "null" || t === "list" ? t : `\\${resolve(t)}`));
}

function itemType(generatedDir, namespace, responseType) {
  const rel = responseType.replace(/^\\/, "").replace(`${namespace}\\`, "").split("\\");
  const file = join(generatedDir, ...rel) + ".php";
  if (!existsSync(file)) throw new Error(`model file for ${responseType} not found at ${file}`);
  const text = readFileSync(file, "utf8");
  const m = text.match(/@return array<(\w+)>\|null\s*\*\/\s*public function getItems\(\)/);
  if (!m) throw new Error(`${responseType} has no getItems()`);
  return `\\${context(text).resolve(m[1])}`;
}

const SHAPE_KEY = (k) => (/^[A-Za-z_]\w*$/.test(k) ? k : `'${String(k).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);
const literal = (v) => (typeof v === "string" ? `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'` : v === null ? "null" : typeof v === "boolean" ? String(v) : String(v));

/** A phpstan type for a query-parameter schema, as a caller passes it. */
function phpstanType(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 6) return "mixed";
  const union = (members) => {
    const parts = [...new Set(members.flatMap((m) => phpstanType(m, depth + 1).split("|")))];
    return parts.includes("mixed") ? "mixed" : parts.join("|");
  };
  if (schema.anyOf || schema.oneOf) return union(schema.anyOf ?? schema.oneOf);
  if (Array.isArray(schema.type)) return union(schema.type.map((t) => ({ ...schema, type: t })));
  if (schema.const !== undefined) return literal(schema.const);
  if (schema.enum) return schema.enum.map(literal).join("|");
  switch (schema.type) {
    case "null":
      return "null";
    case "boolean":
      return "bool";
    case "integer":
      return "int";
    case "number":
      return "int|float";
    case "string":
      return schema.format === "date-time" || schema.format === "date" ? "string|\\DateTimeInterface" : "string";
    case "array":
      return `list<${phpstanType(schema.items, depth + 1)}>`;
  }
  if (schema.type === "object" || schema.properties || schema.additionalProperties !== undefined) {
    const props = Object.entries(schema.properties ?? {});
    if (!props.length) {
      const extra = schema.additionalProperties;
      return `array<string, ${extra && typeof extra === "object" && Object.keys(extra).length ? phpstanType(extra, depth + 1) : "mixed"}>`;
    }
    const required = new Set(schema.required ?? []);
    return `array{${props.map(([k, v]) => `${SHAPE_KEY(k)}${required.has(k) ? "" : "?"}: ${phpstanType(v, depth + 1)}`).join(", ")}}`;
  }
  return "mixed";
}

/** True when the schema only allows an object, so an empty PHP array means "no filter". */
function objectOnly(schema) {
  const members = schema.anyOf ?? schema.oneOf ?? [schema];
  const kinds = members.filter((m) => m.type !== "null");
  return kinds.length > 0 && kinds.every((m) => m.type === "object" || (!m.type && (m.properties || m.additionalProperties !== undefined)));
}

/** `array{limit?: int, status?: …}` for an operation's query parameters. */
function queryShape(op) {
  const fields = op.queryParams.map((q) => `${SHAPE_KEY(q.name)}${q.required ? "" : "?"}: ${phpstanType(q.schema)}`);
  return fields.length ? `array{${fields.join(", ")}}` : "array<string, mixed>";
}

const docblock = (lines, indent = "    ") =>
  lines.length ? [`${indent}/**`, ...lines.map((l) => `${indent} * ${l}`.trimEnd()), `${indent} */`] : [];

const phpString = (s) => `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** The schema a Kiota model class stands for: `PaymentGroupWithRelations_invoice` is the invoice property of that schema. */
function classSchema(spec, cls) {
  const schemas = spec.components?.schemas ?? {};
  const parts = cls.split("_");
  for (let i = parts.length; i > 0; i--) {
    let schema = schemas[parts.slice(0, i).join("_")];
    if (!schema) continue;
    for (const prop of parts.slice(i)) {
      schema = objectSchema(spec, schema)?.properties?.[prop];
      if (!schema) return null;
    }
    return objectSchema(spec, schema);
  }
  return null;
}

function objectSchema(spec, schema, depth = 0) {
  if (!schema || depth > 8) return null;
  if (schema.$ref) return objectSchema(spec, schema.$ref.replace(/^#\//, "").split("/").reduce((a, k) => a?.[k], spec), depth + 1);
  if (schema.properties) return schema;
  for (const m of schema.anyOf ?? schema.oneOf ?? schema.allOf ?? []) {
    const found = objectSchema(spec, m, depth + 1);
    if (found) return found;
  }
  if (schema.type === "array" || schema.items) return objectSchema(spec, schema.items, depth + 1);
  return null;
}

/**
 * Kiota PHP leaves out properties it cannot type (free JSON such as `metadata`, `{}` schemas): their
 * values arrive in additionalData. Give each one a getter and setter on the model that read and
 * write that entry as plain PHP values, so `$group->getMetadata()` is an array.
 */
function freeJsonAccessors(root, generatedDir, spec) {
  const files = {};
  for (const file of walkFiles(join(generatedDir, "Models"), ".php")) {
    const cls = file.text.match(/^class (\w+) implements [^\n]*AdditionalDataHolder/m)?.[1];
    if (!cls) continue;
    const schema = classSchema(spec, cls);
    if (!schema) continue;
    const added = [];
    for (const name of Object.keys(schema.properties)) {
      if (file.text.includes(`'${name}' => fn(ParseNode $n)`)) continue;
      const method = pascal(name).replace(/[^A-Za-z0-9_]/g, "");
      if (!method || file.text.includes(`function get${method}(`) || file.text.includes(`function set${method}(`)) continue;
      added.push(
        ``,
        `    /**`,
        `     * Gets the ${name} property value: free-form JSON as plain PHP values (arrays, strings, numbers, booleans, null).`,
        `     * @return mixed`,
        `    */`,
        `    public function get${method}(): mixed {`,
        `        return $this->additionalData[${phpString(name)}] ?? null;`,
        `    }`,
        ``,
        `    /**`,
        `     * Sets the ${name} property value: any JSON-encodable PHP value.`,
        `     * @param mixed $value Value to set for the ${name} property.`,
        `    */`,
        `    public function set${method}(mixed $value): void {`,
        `        $this->additionalData ??= [];`,
        `        $this->additionalData[${phpString(name)}] = $value;`,
        `    }`,
      );
    }
    if (!added.length) continue;
    const end = file.text.lastIndexOf("}");
    files[relative(root, file.path)] = `${file.text.slice(0, end).replace(/\s+$/, "")}\n${added.join("\n")}\n\n}\n`;
  }
  return files;
}

export function emit({ ops, spec, root, target }) {
  const generatedDir = join(root, target.generatedDir);
  attachBuilders(ops, scan(generatedDir));
  const tree = resourceTree(ops);
  checkNames(tree);

  const ns = "Tillor\\Resources";
  const dir = "src/Resources";
  const files = {};
  const className = (node) => {
    const parts = [];
    for (let n = node; n?.name; n = n.parent) parts.unshift(pascal(n.name));
    return `${parts.join("")}Resource`;
  };
  const childrenBlock = (node) => {
    const entries = [...node.children].map(([name, child]) => `        ${phpString(name)} => ${className(child)}::class,`);
    return [`    protected const CHILDREN = [`, ...entries, `    ];`];
  };
  const propertyDocs = (node) => [...node.children].map(([name, child]) => `@property-read ${className(child)} $${name} The ${name} resource.`);

  const emitNode = (node) => {
    const L = [`<?php`, ``, `// ${HEADER}`, ``, `declare(strict_types=1);`, ``, `namespace ${ns};`, ``, `use Tillor\\Internal\\Operation;`, `use Tillor\\Internal\\Resource;`, `use Tillor\\RequestOptions;`, ``];
    L.push(...docblock([`The ${node.name} resource.`, ...(node.children.size ? ["", ...propertyDocs(node)] : [])], ""));
    L.push(`final class ${className(node)} extends Resource`, `{`, ...childrenBlock(node));
    for (const op of node.ops) {
      const k = op.kiota;
      const multipart = op.bodyMediaType === "multipart/form-data";
      const binaryBody = k.body && /StreamInterface$/.test(k.body);
      const pathArgs = op.pathParams.map((p) => `string $${safeVar(p)}`);
      const bodyType = !k.body ? null : multipart ? "array" : binaryBody ? "mixed" : `\\${k.body}|array`;
      const args = [...pathArgs, ...(bodyType ? [`${bodyType} $body`] : []), ...(op.queryParams.length ? ["array $query = []"] : []), "RequestOptions|array|null $request = null"];
      const queryNames = `[${op.queryParams.map((q) => `${phpString(q.name)} => ${objectOnly(q.schema)}`).join(", ")}]`;
      const operation = `new Operation(${phpString(op.key)}, '${op.httpMethod.toUpperCase()}', ${op.orgScoped}, ${op.idempotent}, [${op.pathParams.map((p) => phpString(op.placeholder[p])).join(", ")}], ${op.orgScoped ? phpString(op.placeholder.organizationId) : "null"}, ${queryNames})`;
      const hasQuery = op.queryParams.length > 0;
      const values = `[${op.pathParams.map((p) => `$${safeVar(p)}`).join(", ")}]`;
      const build = `static fn ($a, array $p) => new \\${op.builder.fqn}($p, $a)`;
      const payload = !k.body ? "" : multipart ? "$this->ctx->multipart($body)" : binaryBody ? "$this->ctx->stream($body)" : `$this->ctx->body($body, \\${k.body}::class)`;
      const errorMap = `[${op.errors.map(([code, schema]) => `'${code}' => [\\${target.namespace.replace(/\\/g, "\\")}\\Models\\${schema}::class, 'createFromDiscriminatorValue']`).join(", ")}]`;
      const call = op.fileRedirect
        ? `fn ($b, $c) => $this->ctx->file($b->to${pascal(op.httpMethod)}RequestInformation(${k.body ? "$payload, " : ""}$c), ${errorMap})`
        : op.locationRedirect
        ? `fn ($b, $c) => $this->ctx->location($b->to${pascal(op.httpMethod)}RequestInformation(${k.body ? "$payload, " : ""}$c), ${errorMap})`
        : k.body
        ? `static fn ($b, $c) => $b->${op.httpMethod}($payload, $c)`
        : `static fn ($b, $c) => $b->${op.httpMethod}($c)`;
      const tail = `${phpString(k.config)}, ${hasQuery ? "$query" : "[]"}, $request`;
      const doc = docLines(op).map((l) => l.replace(/\*\//g, "*\\/"));
      const params = [
        ...op.pathParams.map((p) => `@param string $${safeVar(p)}${p === "id" || /Id$/.test(p) ? " Id" : ""}`),
        ...(bodyType ? [`@param ${multipart ? "array<string, mixed>" : binaryBody ? "string|resource|\\Psr\\Http\\Message\\StreamInterface" : `\\${k.body}|array<string, mixed>`} $body${multipart ? " Fields; files as \\Tillor\\FileInput" : ""}`] : []),
        ...(hasQuery ? [`@param ${queryShape(op)} $query`, ...op.queryParams.filter((q) => q.description).map((q) => `       ${q.name}: ${q.description.replace(/\s+/g, " ").replace(/\*\//g, "*\\/")}`)] : []),
        `@param RequestOptions|array{timeout?: float, maxRetries?: int, idempotencyKey?: string, headers?: array<string, string>, organization?: string}|null $request`,
      ];
      const pre = payload ? [`        $payload = ${payload};`] : [];
      const names = methodNames(op);
      const method = (name, ret, retDoc, body) => {
        L.push(``, ...docblock([...doc, ...(doc.length ? [""] : []), ...params, `@return ${retDoc}`, ...(op.deprecated ? ["@deprecated"] : [])]));
        L.push(`    public function ${safeMethod(name)}(${args.join(", ")}): ${ret}`, `    {`, ...pre, `        ${body}`, `    }`);
      };
      if (op.paginated) {
        const item = itemType(generatedDir, target.namespace, k.returns);
        const common = `${operation}, ${values}, ${build}, ${call}, ${tail}`;
        method(names.page, "\\Tillor\\Page", `\\Tillor\\Page<${item}>`, `return $this->ctx->page(${common});`);
        method(names.iterate, "\\Tillor\\PageIterator", `\\Tillor\\PageIterator<${item}>`, `return $this->ctx->iterate(${common});`);
      } else {
        const retDoc = op.fileRedirect
          ? "\\Psr\\Http\\Message\\StreamInterface The file the API redirects to. Credentials are not sent to its host."
          : op.locationRedirect
          ? "string The URL the API redirects to, to open in a browser. It is not fetched."
          : k.returns ? `${k.returns}|null` : "void";
        const ret = op.fileRedirect ? "\\Psr\\Http\\Message\\StreamInterface" : op.locationRedirect ? "string" : k.returns ? "mixed" : "void";
        const body = `${op.fileRedirect || op.locationRedirect || k.returns ? "return " : ""}$this->ctx->send(${operation}, ${values}, ${build}, ${call}, ${tail});`;
        method(names.call, ret, retDoc, body);
      }
    }
    L.push(`}`, ``);
    files[`${dir}/${className(node)}.php`] = L.join("\n");
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

  Object.assign(files, freeJsonAccessors(root, generatedDir, spec));

  files[`${dir}/TillorResources.php`] = [
    `<?php`,
    ``,
    `// ${HEADER}`,
    ``,
    `declare(strict_types=1);`,
    ``,
    `namespace ${ns};`,
    ``,
    `use Tillor\\Internal\\Resource;`,
    ``,
    ...docblock(["Every resource of the Tillor API; \\Tillor\\Tillor extends it.", "", ...propertyDocs(tree)], ""),
    `abstract class TillorResources extends Resource`,
    `{`,
    ...childrenBlock(tree),
    `}`,
    ``,
  ].join("\n");
  return files;
}
