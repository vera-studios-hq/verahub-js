import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The publisher spec in `spec/publisher.json`, to check the requests the SDK sends: the API refuses
 * a query parameter or body field its operation does not define, a missing required one or
 * required header, and a value outside the schema.
 *
 * It checks the schema keywords the spec's requests use, and the headers the operation names as
 * parameters. Not checked: `oneOf`, `const`, and type arrays (no request schema has them).
 */
type Node = Readonly<Record<string, unknown>>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nodes(value: unknown): Node[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

export class Spec {
  static readonly publisher = new Spec(
    // Tests run from the repository root.
    JSON.parse(readFileSync(resolve("spec/publisher.json"), "utf8")),
  );

  private readonly document: Node;

  constructor(document: unknown) {
    if (!isNode(document)) {
      throw new Error("The spec is not an object");
    }
    this.document = document;
  }

  /** What the API would refuse in the request, one line each; empty when it conforms. */
  violations(request: {
    method: string;
    rawPath: string;
    query: Readonly<Record<string, readonly string[]>>;
    headers?: Readonly<Record<string, string>>;
    body?: string | null;
  }): string[] {
    const { method, rawPath, query, headers = {}, body = null } = request;
    const found = this.operation(method, rawPath);
    if (found === null) {
      return [`${method} ${rawPath} is not in the spec`];
    }
    const [template, operation, pathValues] = found;
    const name = `${method} ${template}`;
    const violations: string[] = [];
    const allParameters = nodes(operation["parameters"]).map((parameter) => this.resolved(parameter));
    for (const parameter of allParameters.filter((candidate) => candidate["in"] === "path")) {
      const key = String(parameter["name"]);
      violations.push(
        ...this.check(pathValues[key] ?? "", this.resolved(parameter["schema"]), `path.${key}`).map(
          (violation) => `${name}: ${violation}`,
        ),
      );
    }
    const parameters = allParameters.filter((candidate) => candidate["in"] === "query");
    for (const key of Object.keys(query).toSorted()) {
      const values = query[key] ?? [];
      const parameter = parameters.find((candidate) => candidate["name"] === key);
      if (parameter === undefined) {
        violations.push(`${name}: query parameter ${key} is not in the spec`);
        continue;
      }
      const schema = this.resolved(parameter["schema"]);
      const value: unknown =
        schema["type"] === "array" ? values : values.length === 1 ? queryValue(values[0] ?? "", schema) : values;
      violations.push(...this.check(value, schema, `query.${key}`).map((violation) => `${name}: ${violation}`));
    }
    for (const parameter of parameters.filter((candidate) => candidate["required"] === true)) {
      const key = String(parameter["name"]);
      if (query[key] === undefined) {
        violations.push(`${name}: required query parameter ${key} is missing`);
      }
    }
    const sent = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    for (const parameter of allParameters.filter((candidate) => candidate["in"] === "header")) {
      const key = String(parameter["name"]);
      const value = sent[key.toLowerCase()];
      if (value === undefined) {
        if (parameter["required"] === true) {
          violations.push(`${name}: required header ${key} is missing`);
        }
        continue;
      }
      violations.push(
        ...this.check(value, this.resolved(parameter["schema"]), `header.${key}`).map(
          (violation) => `${name}: ${violation}`,
        ),
      );
    }
    const requestBody = isNode(operation["requestBody"]) ? operation["requestBody"] : null;
    const content = requestBody !== null && isNode(requestBody["content"]) ? requestBody["content"] : null;
    if (body !== null && body !== "") {
      const json = content !== null && isNode(content["application/json"]) ? content["application/json"] : null;
      if (json === null || json["schema"] === undefined) {
        return [...violations, `${name}: sends a body the operation does not take`];
      }
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        return [...violations, `${name}: the body is not JSON`];
      }
      violations.push(
        ...this.check(value, this.resolved(json["schema"]), "body").map((violation) => `${name}: ${violation}`),
      );
    } else if (requestBody?.["required"] === true) {
      violations.push(`${name}: the required body is missing`);
    }
    return violations;
  }

  /**
   * The operation of `method` whose path template matches `rawPath` segment by segment, an encoded
   * `/` staying inside its segment and a parameter never empty; a template with fewer parameters
   * wins, so a literal path is preferred over a parameter. With the parameters' values, decoded as
   * the server reads them.
   */
  private operation(method: string, rawPath: string): [string, Node, Record<string, string>] | null {
    const segments = rawPath.split("/");
    const paths = isNode(this.document["paths"]) ? this.document["paths"] : {};
    const templates = Object.keys(paths).toSorted(
      (left, right) => parameterCount(left) - parameterCount(right) || left.localeCompare(right),
    );
    for (const template of templates) {
      const parts = template.split("/");
      const item = paths[template];
      const operation = isNode(item) ? item[method.toLowerCase()] : undefined;
      if (
        parts.length !== segments.length ||
        !isNode(operation) ||
        !parts.every((part, index) => (part.startsWith("{") ? segments[index] !== "" : part === segments[index]))
      ) {
        continue;
      }
      const values: Record<string, string> = {};
      parts.forEach((part, index) => {
        if (part.startsWith("{")) {
          const segment = segments[index] ?? "";
          let decoded = segment;
          try {
            decoded = decodeURIComponent(segment);
          } catch {
            // A segment that is not valid percent-encoding stays as it is.
          }
          values[part.slice(1, -1)] = decoded;
        }
      });
      return [template, operation, values];
    }
    return null;
  }

  private resolved(node: unknown): Node {
    let current: Node = isNode(node) ? node : {};
    while (typeof current["$ref"] === "string") {
      let target: unknown = this.document;
      for (const key of current["$ref"].slice(2).split("/")) {
        target = isNode(target) ? target[key] : undefined;
      }
      current = isNode(target) ? target : {};
    }
    return current;
  }

  private check(value: unknown, schema: Node, path: string): string[] {
    const options = schema["enum"];
    if (Array.isArray(options) && !options.some((option) => String(option) === String(value))) {
      return [`${path} is ${String(value)}, not one of the spec's values`];
    }
    switch (schema["type"]) {
      case "object":
        return isNode(value) ? this.checkObject(value, schema, path) : [`${path} is not an object`];
      case "array": {
        if (!Array.isArray(value)) {
          return [`${path} is not an array`];
        }
        const found: string[] = [];
        if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
          found.push(`${path} has fewer than ${String(schema["minItems"])} items`);
        }
        if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
          found.push(`${path} has more than ${String(schema["maxItems"])} items`);
        }
        const items = this.resolved(schema["items"]);
        value.forEach((item, index) => found.push(...this.check(item, items, `${path}[${String(index)}]`)));
        return found;
      }
      case "string":
        return typeof value === "string" ? checkString(value, schema, path) : [`${path} is not a string`];
      case "boolean":
        return typeof value === "boolean" ? [] : [`${path} is not a boolean`];
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return [`${path} is not an integer`];
        }
        if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
          return [`${path} is below ${String(schema["minimum"])}`];
        }
        if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
          return [`${path} is above ${String(schema["maximum"])}`];
        }
        return [];
      default:
        return value === null ? [`${path} is null`] : [];
    }
  }

  private checkObject(object: Node, schema: Node, path: string): string[] {
    const found: string[] = [];
    const properties = isNode(schema["properties"]) ? schema["properties"] : {};
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    for (const key of required) {
      if (typeof key === "string" && object[key] === undefined) {
        found.push(`${path}.${key} is required`);
      }
    }
    const names = this.resolved(schema["propertyNames"]);
    for (const key of Object.keys(object).toSorted()) {
      found.push(...checkString(key, names, `${path} property name ${key}`));
      const property = properties[key];
      if (property !== undefined) {
        found.push(...this.check(object[key], this.resolved(property), `${path}.${key}`));
      } else if (schema["additionalProperties"] === false) {
        found.push(`${path}.${key} is not in the schema`);
      } else if (isNode(schema["additionalProperties"])) {
        found.push(...this.check(object[key], this.resolved(schema["additionalProperties"]), `${path}.${key}`));
      }
    }
    return found;
  }
}

function parameterCount(template: string): number {
  return template.split("{").length - 1;
}

function queryValue(text: string, schema: Node): unknown {
  switch (schema["type"]) {
    case "integer":
      return /^-?\d+$/.test(text) ? Number(text) : text;
    case "boolean":
      return text === "true" ? true : text === "false" ? false : text;
    default:
      return text;
  }
}

function checkString(value: string, schema: Node, path: string): string[] {
  const found: string[] = [];
  const length = Array.from(value).length;
  if (typeof schema["minLength"] === "number" && length < schema["minLength"]) {
    found.push(`${path} is shorter than ${String(schema["minLength"])}`);
  }
  if (typeof schema["maxLength"] === "number" && length > schema["maxLength"]) {
    found.push(`${path} is longer than ${String(schema["maxLength"])}`);
  }
  if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"], "u").test(value)) {
    found.push(`${path} does not match ${schema["pattern"]}`);
  }
  if (
    schema["format"] === "date-time" &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    found.push(`${path} is not a date-time`);
  }
  return found;
}
