// PHP facade: one class per resource over the Kiota request builders.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** `array{limit?: int, include?: list<string>}` for a Kiota query-parameter class. */
function queryShape(file) {
  const text = readFileSync(file, "utf8");
  const fields = [];
  const re = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*public \??[\w\\]+ \$(\w+)/g;
  for (const m of text.matchAll(re)) {
    const key = m[1].match(/@QueryParameter\("([^"]+)"\)/)?.[1] ?? m[2];
    const declared = m[1].match(/@var (\S+) \$/)?.[1] ?? "mixed";
    const base = declared.replace(/\|null$/, "");
    let type;
    if (base.startsWith("array<")) type = "list<string>|string";
    else if (base === "float") type = "int|float";
    else if (base === "DateTime") type = "\\DateTimeInterface|string";
    else if (PRIMITIVES.has(base)) type = base;
    else type = "string";
    fields.push(`${/^[A-Za-z_]\w*$/.test(key) ? key : `'${key}'`}?: ${type}`);
  }
  return fields.length ? `array{${fields.join(", ")}}` : "array<string, mixed>";
}

const docblock = (lines, indent = "    ") =>
  lines.length ? [`${indent}/**`, ...lines.map((l) => `${indent} * ${l}`.trimEnd()), `${indent} */`] : [];

const phpString = (s) => `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export function emit({ ops, root, target }) {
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
      const args = [...pathArgs, ...(bodyType ? [`${bodyType} $body`] : []), ...(k.query ? ["array $query = []"] : []), "RequestOptions|array|null $request = null"];
      const operation = `new Operation(${phpString(op.key)}, '${op.httpMethod.toUpperCase()}', ${op.orgScoped}, ${op.idempotent}, [${op.pathParams.map((p) => phpString(op.placeholder[p])).join(", ")}], ${op.orgScoped ? phpString(op.placeholder.organizationId) : "null"})`;
      const values = `[${op.pathParams.map((p) => `$${safeVar(p)}`).join(", ")}]`;
      const build = `static fn ($a, array $p) => new \\${op.builder.fqn}($p, $a)`;
      const payload = !k.body ? "" : multipart ? "$this->ctx->multipart($body)" : binaryBody ? "$this->ctx->stream($body)" : `$this->ctx->body($body, \\${k.body}::class)`;
      const errorMap = `[${op.errors.map(([code, schema]) => `'${code}' => [\\${target.namespace.replace(/\\/g, "\\")}\\Models\\${schema}::class, 'createFromDiscriminatorValue']`).join(", ")}]`;
      const call = op.fileRedirect
        ? `fn ($b, $c) => $this->ctx->file($b->to${pascal(op.httpMethod)}RequestInformation(${k.body ? "$payload, " : ""}$c), ${errorMap})`
        : k.body
        ? `static fn ($b, $c) => $b->${op.httpMethod}($payload, $c)`
        : `static fn ($b, $c) => $b->${op.httpMethod}($c)`;
      const tail = `${phpString(k.config)}, ${k.query ? phpString(k.query) : "null"}, ${k.query ? "$query" : "[]"}, $request`;
      const doc = docLines(op).map((l) => l.replace(/\*\//g, "*\\/"));
      const params = [
        ...op.pathParams.map((p) => `@param string $${safeVar(p)}${p === "id" || /Id$/.test(p) ? " Id" : ""}`),
        ...(bodyType ? [`@param ${multipart ? "array<string, mixed>" : binaryBody ? "string|resource|\\Psr\\Http\\Message\\StreamInterface" : `\\${k.body}|array<string, mixed>`} $body${multipart ? " Fields; files as \\Tillor\\FileInput" : ""}`] : []),
        ...(k.query ? [`@param ${queryShape(k.queryFile)} $query`] : []),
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
        const retDoc = op.fileRedirect ? "\\Psr\\Http\\Message\\StreamInterface The file the API redirects to. Credentials are not sent to its host." : k.returns ? `${k.returns}|null` : "void";
        const ret = op.fileRedirect ? "\\Psr\\Http\\Message\\StreamInterface" : k.returns ? "mixed" : "void";
        const body = `${op.fileRedirect || k.returns ? "return " : ""}$this->ctx->send(${operation}, ${values}, ${build}, ${call}, ${tail});`;
        method(names.call, ret, retDoc, body);
      }
    }
    L.push(`}`, ``);
    files[`${dir}/${className(node)}.php`] = L.join("\n");
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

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
