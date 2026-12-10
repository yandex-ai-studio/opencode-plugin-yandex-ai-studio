/**
 * A small JSON-schema checker for the plugin's RPC contract. It supports the
 * keywords the contract uses (and not much more), so tests fail when an event
 * or a method result no longer matches what OpenCode validates.
 */

export interface Schema {
  readonly type?: string | readonly string[]
  readonly properties?: Record<string, Schema>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | Schema
  readonly enum?: readonly unknown[]
  readonly items?: Schema
}

function kindOf(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function matches(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return kindOf(value) === "object"
    case "array":
      return Array.isArray(value)
    case "null":
      return value === null
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    default:
      return typeof value === type
  }
}

/** Returns the list of problems; an empty list means `value` conforms to `schema`. */
export function validateSchema(schema: Schema, value: unknown, path = "$"): string[] {
  const problems: string[] = []
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.length > 0 && !types.some((type) => matches(type, value))) {
    return [`${path}: expected ${types.join(" | ")}, got ${kindOf(value)}`]
  }
  if (schema.enum && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    problems.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`)
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => problems.push(...validateSchema(schema.items!, item, `${path}[${index}]`)))
  }
  if (kindOf(value) === "object" && value !== null) {
    const object = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!(key in object)) problems.push(`${path}: required property "${key}" is missing`)
    }
    for (const [key, item] of Object.entries(object)) {
      // An optional property left out is passed as `undefined` by the plugin.
      if (item === undefined) continue
      const property = schema.properties?.[key]
      if (property) problems.push(...validateSchema(property, item, `${path}.${key}`))
      else if (schema.additionalProperties === false) problems.push(`${path}: property "${key}" is not allowed`)
      // A property the schema does not name is checked against the schema of `additionalProperties`.
      else if (typeof schema.additionalProperties === "object") {
        problems.push(...validateSchema(schema.additionalProperties, item, `${path}.${key}`))
      }
    }
  }
  return problems
}
