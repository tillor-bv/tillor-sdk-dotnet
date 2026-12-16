// TypeScript facade: one class per resource over the Kiota request builders.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { HEADER, attachBuilders, checkNames, docLines, methodNames, parseUriTemplate, pascal, resourceTree, walkFiles } from "./shared.mjs";

function scan(dir) {
  const builders = [];
  for (const file of walkFiles(dir, ".ts")) {
    for (const m of file.text.matchAll(/export const (\w+)RequestBuilderUriTemplate = "([^"]+)"/g)) {
      const name = `${m[1]}RequestBuilder`;
      const iface = file.text.match(new RegExp(`export interface ${name} extends BaseRequestBuilder<${name}> \\{([\\s\\S]*?)\\n\\}`));
      if (!iface) continue;
      const methods = {};
      for (const mm of iface[1].matchAll(/^\s+(get|post|put|patch|delete|head)\((body: [^,]+, )?requestConfiguration\?: RequestConfiguration<(\w+)>/gm)) {
        methods[mm[1]] = { query: mm[3] === "object" ? null : mm[3], hasBody: !!mm[2] };
      }
      builders.push({
        name,
        file: file.path,
        hasNavigation: file.text.includes(`export const ${name}NavigationMetadata`),
        methods,
        ...parseUriTemplate(m[2]),
      });
    }
  }
  return builders;
}

export function emit({ ops, root, target }) {
  const generatedDir = join(root, target.generatedDir);
  attachBuilders(ops, scan(generatedDir));
  const tree = resourceTree(ops);
  checkNames(tree);

  const modules = new Map();
  const moduleAlias = (file) => {
    if (!modules.has(file)) modules.set(file, `g${modules.size}`);
    return modules.get(file);
  };

  const opMeta = [];
  const metaIndex = (op) => {
    opMeta.push(
      `  { key: ${JSON.stringify(op.key)}, method: "${op.httpMethod.toUpperCase()}", orgScoped: ${op.orgScoped}, idempotent: ${op.idempotent}, placeholders: ${JSON.stringify(op.pathParams.map((p) => op.placeholder[p]))}, organizationPlaceholder: ${op.orgScoped ? JSON.stringify(op.placeholder.organizationId) : "null"} },`,
    );
    return opMeta.length - 1;
  };

  const classes = [];
  const className = (node) => {
    const parts = [];
    for (let n = node; n?.name; n = n.parent) parts.unshift(pascal(n.name));
    return `${parts.join("")}Resource`;
  };

  const emitNode = (node) => {
    const lines = [];
    lines.push(`export class ${className(node)} {`);
    lines.push(`  /** @internal */`);
    lines.push(`  constructor(private readonly ctx: ClientContext) {}`);
    for (const [name, child] of node.children) {
      lines.push(``, `  get ${name}(): ${className(child)} {`);
      lines.push(`    return this.ctx.resource(${JSON.stringify(`${child.parent === tree ? "" : className(node) + "."}${name}`)}, () => new ${className(child)}(this.ctx));`);
      lines.push(`  }`);
    }
    for (const op of node.ops) {
      const g = moduleAlias(op.builder.file);
      const b = `${g}.${op.builder.name}`;
      const build = `(a, p) => apiClientProxifier<${b}>(a, p, ${op.builder.hasNavigation ? `${g}.${op.builder.name}NavigationMetadata` : "undefined"}, ${g}.${op.builder.name}RequestsMetadata)`;
      const idx = metaIndex(op);
      const params = op.pathParams.map((p) => `${safe(p)}: string`);
      const pathValues = `[${op.pathParams.map(safe).join(", ")}]`;
      const multipart = op.bodyMediaType === "multipart/form-data";
      if (op.kiota.hasBody) params.push(multipart ? `body: MultipartInput` : `body: Parameters<${b}["${op.httpMethod}"]>[0]`);
      const query = op.kiota.query ? `${g}.${op.kiota.query}` : null;
      if (query) params.push(`options?: ${query}`);
      params.push(`request?: RequestOptions`);
      const bodyArg = op.kiota.hasBody ? (multipart ? "await this.ctx.multipart(body), " : "body, ") : "";
      const run = op.fileRedirect
        ? `(b, c) => this.ctx.file(b.to${pascal(op.httpMethod)}RequestInformation(${bodyArg}c), ${g}.${op.builder.name}RequestsMetadata.${op.httpMethod}?.errorMappings)`
        : `${multipart ? "async " : ""}(b, c) => b.${op.httpMethod}(${bodyArg}c)`;
      const q = query ? "options" : "undefined";
      const names = methodNames(op);
      const doc = docLines(op);
      const jsdoc = (extra = []) => {
        const all = [...doc, ...extra];
        if (op.deprecated) all.push("@deprecated");
        return all.length ? [`  /**`, ...all.map((l) => `   * ${l}`.trimEnd()), `   */`] : [];
      };
      if (op.paginated) {
        lines.push(``, ...jsdoc([`@returns One page; \`nextPage()\` fetches the next one.`]));
        lines.push(`  ${names.page}(${params.join(", ")}) {`);
        lines.push(`    return this.ctx.page(OPS[${idx}], ${pathValues}, ${build}, ${run}, ${q}, request);`);
        lines.push(`  }`);
        lines.push(``, ...jsdoc([`@returns Every item over all pages, fetched page by page as you iterate.`]));
        lines.push(`  ${names.iterate}(${params.join(", ")}) {`);
        lines.push(`    return this.ctx.iterate(OPS[${idx}], ${pathValues}, ${build}, ${run}, ${q}, request);`);
        lines.push(`  }`);
      } else {
        lines.push(``, ...jsdoc(op.fileRedirect ? [`@returns The file the API redirects to. Credentials are not sent to its host.`] : []));
        lines.push(`  ${names.call}(${params.join(", ")}) {`);
        lines.push(`    return this.ctx.send(OPS[${idx}], ${pathValues}, ${build}, ${run}, ${q}, request);`);
        lines.push(`  }`);
      }
    }
    lines.push(`}`);
    classes.push(lines.join("\n"));
    for (const child of node.children.values()) emitNode(child);
  };
  for (const child of tree.children.values()) emitNode(child);

  const rootLines = [`export class TillorResources {`, `  /** @internal */`, `  constructor(protected readonly ctx: ClientContext) {}`];
  for (const [name, child] of tree.children) {
    rootLines.push(``, `  get ${name}(): ${className(child)} {`, `    return this.ctx.resource(${JSON.stringify(name)}, () => new ${className(child)}(this.ctx));`, `  }`);
  }
  rootLines.push(`}`);

  const srcDir = join(root, "src");
  const imports = [...modules].map(([file, alias]) => `import * as ${alias} from "./${relative(srcDir, file).replace(/\.ts$/, ".js")}";`);
  const out = [
    `// ${HEADER}`,
    `/* eslint-disable */`,
    `import { apiClientProxifier } from "@microsoft/kiota-abstractions";`,
    `import type { ClientContext, OperationMeta, RequestOptions } from "./core/context.js";`,
    `import type { MultipartInput } from "./core/multipart.js";`,
    ...imports,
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
    "src/resources.ts": out,
    "src/version.ts": `// ${HEADER}\nexport const SDK_NAME = ${JSON.stringify(pkg.name)};\nexport const SDK_VERSION = ${JSON.stringify(pkg.version)};\n`,
  };
}

const RESERVED = new Set(["arguments", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "eval", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield", "body", "options", "request"]);
const safe = (name) => (RESERVED.has(name) ? `${name}Value` : name.replace(/[^A-Za-z0-9_]/g, "_"));
