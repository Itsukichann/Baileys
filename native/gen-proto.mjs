// Generate the R-3 protobuf schema tables from WAProto/WAProto.proto:
//   native/src/protoschema.rs   (Rust: field id -> wire category, per type)
//   src/Hybrid/proto-schema.ts   (TS: field metadata + enum tables for the
//                                 bridge flatten/unflatten walks)
// Scope: the transitive closure of the hot-path roots (Message,
// WebMessageInfo, HandshakeMessage, ClientPayload). Run:
//   node native/gen-proto.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const protoPath = join(here, '..', 'WAProto', 'WAProto.proto')
let src = readFileSync(protoPath, 'utf8')

// Strip block comments, then line comments (no string literal in this
// .proto contains a comment marker).
src = src.replace(/\/\*[\s\S]*?\*\//g, '')
src = src
	.split('\n')
	.map((line) => {
		const idx = line.indexOf('//')
		return idx === -1 ? line : line.slice(0, idx)
	})
	.join('\n')

const SCALARS = new Set([
	'double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64',
	'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes'
])
const VARINT_SCALARS = new Set(['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'bool'])
const FIXED32_SCALARS = new Set(['fixed32', 'sfixed32', 'float'])
const FIXED64_SCALARS = new Set(['fixed64', 'sfixed64', 'double'])

// --- tiny recursive-descent parser over the .proto text -------------------
const tokens = src.match(/[A-Za-z_][\w.]*(?:<[^>]*>)?|[{}()=;[\],]|"[^"]*"|-?\d+/g) || []
let pos = 0
const peek = () => tokens[pos]
const next = () => tokens[pos++]

const messages = new Map() // fullName -> { name, fields: [], nested: [] }
const enums = new Map() // fullName -> { name, values: Map }

const parseField = (text) => {
	// text like: optional uint32 foo = 1 [packed = true]; | map<string, string> m = 2;
	const m = text.match(/^(?:(optional|required|repeated)\s+)?(map<[^>]+>|[\w.]+)\s+(\w+)\s*=\s*(\d+)\s*(\[[^\]]*\])?$/)
	if (!m) return null
	return { label: m[1] || 'singular', type: m[2], name: m[3], id: Number(m[4]), options: m[5] || '' }
}

const parseBlock = (scopeName) => {
	// consumes until matching '}' (the opening '{' already consumed)
	const fields = []
	while (pos < tokens.length) {
		const t = next()
		if (t === '}') break
		if (t === 'message' || t === 'enum') {
			const name = next()
			const full = scopeName ? `${scopeName}.${name}` : name
			if (next() !== '{') throw new Error(`expected { after ${t} ${name}`)
			if (t === 'message') {
				const inner = parseBlock(full)
				messages.set(full, { name: full, fields: inner })
			} else {
				const values = new Map()
				let stmt = ''
				while (pos < tokens.length) {
					const tk = next()
					if (tk === '}') break
					if (tk === ';') {
						const vm = stmt.match(/(\w+)\s*=\s*(-?\d+)/)
						if (vm) values.set(vm[1], Number(vm[2]))
						stmt = ''
					} else {
						stmt += (stmt ? ' ' : '') + tk
					}
				}
				enums.set(full, { name: full, values })
			}
		} else if (t === 'oneof') {
			next() // oneof name
			if (next() !== '{') throw new Error('expected { after oneof')
			fields.push(...parseBlock(scopeName))
		} else if (t === 'option' || t === 'reserved' || t === 'extensions') {
			while (pos < tokens.length && next() !== ';') { /* skip */ }
		} else {
			// a field statement: accumulate until ';'
			let stmt = t
			while (pos < tokens.length) {
				const tk = next()
				if (tk === ';') break
				stmt += ' ' + tk
			}

			const f = parseField(stmt.trim())
			if (f) fields.push(f)
		}
	}

	return fields
}

while (pos < tokens.length) {
	const t = next()
	if (t === 'message' || t === 'enum') {
		const name = next()
		if (next() !== '{') throw new Error(`expected { after ${t} ${name}`)
		if (t === 'message') {
			messages.set(name, { name, fields: parseBlock(name) })
		} else {
			// top-level enum: reuse the block walker by faking a scope
			const values = new Map()
			let stmt = ''
			while (pos < tokens.length) {
				const tk = next()
				if (tk === '}') break
				if (tk === ';') {
					const vm = stmt.match(/(\w+)\s*=\s*(-?\d+)/)
					if (vm) values.set(vm[1], Number(vm[2]))
					stmt = ''
				} else {
					stmt += (stmt ? ' ' : '') + tk
				}
			}
			enums.set(name, { name, values })
		}
	}
}

// --- name resolution --------------------------------------------------------
const resolve = (typeName, scopeName) => {
	if (SCALARS.has(typeName)) return { kind: 'scalar', name: typeName }
	// try progressively shorter scope prefixes, then the bare name
	let scope = scopeName
	for (;;) {
		const cand = scope ? `${scope}.${typeName}` : typeName
		if (messages.has(cand)) return { kind: 'message', name: cand }
		if (enums.has(cand)) return { kind: 'enum', name: cand }
		if (!scope) break
		scope = scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : ''
	}

	// last resort: unique suffix match
	const suffix = `.${typeName}`
	const msgHit = [...messages.keys()].filter((k) => k.endsWith(suffix))
	if (msgHit.length === 1) return { kind: 'message', name: msgHit[0] }
	const enumHit = [...enums.keys()].filter((k) => k.endsWith(suffix))
	if (enumHit.length === 1) return { kind: 'enum', name: enumHit[0] }
	throw new Error(`cannot resolve type ${typeName} in scope ${scopeName}`)
}

// --- closure from the hot-path roots ----------------------------------------
// Hot-path roots per design R-3 (Message, WebMessageInfo, HandshakeMessage,
// ClientPayload) plus the app-state Syncd family (R-7's types; the R-3
// fixture corpus includes app-state shapes, and the closure is generated
// once for both).
const ROOTS = ['Message', 'WebMessageInfo', 'HandshakeMessage', 'ClientPayload', 'SyncdRecord', 'SyncdSnapshot', 'SyncdPatch', 'SyncdMutations']
const closureTypes = new Map() // fullName -> resolved field list
const closureEnums = new Set()
const queue = [...ROOTS]
while (queue.length) {
	const name = queue.shift()
	if (closureTypes.has(name)) continue
	const def = messages.get(name)
	if (!def) throw new Error(`root/type missing: ${name}`)
	const resolved = []
	for (const f of def.fields) {
		if (f.type.startsWith('map<')) {
			const inner = f.type.slice(4, -1).split(',').map((s) => s.trim())
			const keyR = resolve(inner[0], name)
			const valR = resolve(inner[1], name)
			const entryName = `${name}.${f.name}Entry`
			resolved.push({ ...f, mapKey: keyR, mapValue: valR, entryName })
			if (valR.kind === 'message') queue.push(valR.name)
			if (valR.kind === 'enum') closureEnums.add(valR.name)
			if (keyR.kind === 'enum') closureEnums.add(keyR.name)
			// synthesize the entry type
			if (!messages.has(entryName)) {
				messages.set(entryName, {
					name: entryName,
					fields: [
						{ label: 'singular', type: inner[0], name: 'key', id: 1, options: '' },
						{ label: 'singular', type: inner[1], name: 'value', id: 2, options: '' }
					]
				})
			}

			queue.push(entryName)
		} else {
			const r = resolve(f.type, name)
			resolved.push({ ...f, resolved: r })
			if (r.kind === 'message') queue.push(r.name)
			if (r.kind === 'enum') closureEnums.add(r.name)
		}
	}

	closureTypes.set(name, resolved)
}

// packed determination: explicit [packed = true/false], else proto3
// default (repeated numeric/enum/bool scalar => packed).
const isPacked = (f, scalarOrEnum) => {
	if (/packed\s*=\s*true/.test(f.options)) return true
	if (/packed\s*=\s*false/.test(f.options)) return false
	return f.label === 'repeated' && scalarOrEnum !== 'string' && scalarOrEnum !== 'bytes' && scalarOrEnum !== null
}

const wireCat = (r) => {
	if (r.kind === 'message') return 2
	if (r.kind === 'enum') return 0
	if (VARINT_SCALARS.has(r.name)) return 0
	if (FIXED32_SCALARS.has(r.name)) return 3
	if (FIXED64_SCALARS.has(r.name)) return 4
	return 1 // string | bytes
}

// --- emit Rust table ----------------------------------------------------------
const typeIndex = new Map([...closureTypes.keys()].map((n, i) => [n, i]))
let rs = `// GENERATED by native/gen-proto.mjs from WAProto/WAProto.proto — do not edit.
// Wire categories: 0 varint, 1 length-delimited (string/bytes),
// 2 length-delimited (nested message), 3 fixed32, 4 fixed64.

pub struct ProtoFieldDef {
    pub id: u32,
    pub cat: u8,
    pub sub: u16,
    pub repeated: bool,
    // Packing is decided on the TS side (it builds the flat entries);
    // the Rust decoder accepts packed and unpacked wire forms alike.
    // The flag stays in the table so the schema is complete in one place.
    #[allow(dead_code)]
    pub packed: bool,
}

pub struct ProtoTypeDef {
    pub name: &'static str,
    pub fields: &'static [ProtoFieldDef],
}

`
for (const [name, fields] of closureTypes) {
	const idx = typeIndex.get(name)
	rs += `static FIELDS_${idx}: &[ProtoFieldDef] = &[`
	rs += fields
		.map((f) => {
			if (f.entryName) {
				return `{ ProtoFieldDef { id: ${f.id}, cat: 2, sub: ${typeIndex.get(f.entryName)}, repeated: true, packed: false } }`
			}

			const cat = wireCat(f.resolved)
			const sub = f.resolved.kind === 'message' ? typeIndex.get(f.resolved.name) : 65535
			const scalarOrEnum = f.resolved.kind === 'message' ? null : f.resolved.kind === 'enum' ? 'enum' : f.resolved.name
			const packed = cat === 2 ? false : isPacked(f, scalarOrEnum)
			return `{ ProtoFieldDef { id: ${f.id}, cat: ${cat}, sub: ${sub}, repeated: ${f.label === 'repeated'}, packed: ${packed} } }`
		})
		.join(', ')
	rs += '];\n'
}
rs += '\npub static PROTO_TYPES: &[ProtoTypeDef] = &['
rs += [...closureTypes.keys()].map((n) => `{ ProtoTypeDef { name: "${n}", fields: FIELDS_${typeIndex.get(n)} } }`).join(', ')
rs += '];\n'
writeFileSync(join(here, 'src', 'protoschema.rs'), rs)

// --- emit TS table --------------------------------------------------------------
const tsField = (f, ownerName) => {
	if (f.entryName) {
		return `[${JSON.stringify(f.name)}, ${f.id}, ${JSON.stringify(f.entryName)}, 'map', ${JSON.stringify(f.mapKey.kind === 'scalar' ? f.mapKey.name : f.mapKey.name)}, ${JSON.stringify(f.mapValue.kind === 'scalar' ? f.mapValue.name : f.mapValue.name)}]`
	}

	const r = f.resolved
	const typeName = r.kind === 'scalar' ? r.name : r.name
	const scalarOrEnum = r.kind === 'message' ? null : r.kind === 'enum' ? 'enum' : r.name
	return `[${JSON.stringify(f.name)}, ${f.id}, ${JSON.stringify(typeName)}, ${JSON.stringify(f.label === 'repeated' ? 'repeated' : 'singular')}, ${isPacked(f, scalarOrEnum) ? '1' : '0'}]`
}

let ts = `/* eslint-disable */
// GENERATED by native/gen-proto.mjs from WAProto/WAProto.proto — do not edit.
// Per type: [fieldName, fieldId, typeName, rule, packed?] — declaration order
// (the order protobufjs's generated encoders emit fields in).
// Map fields: [fieldName, fieldId, entryTypeName, 'map', keyType, valueType].

export type ProtoFieldTuple = [string, number, string, string, ...(string | number)[]]

export const PROTO_SCHEMA: Record<string, ProtoFieldTuple[]> = {\n`
for (const [name, fields] of closureTypes) {
	ts += `\t${JSON.stringify(name)}: [${fields.map((f) => tsField(f, name)).join(', ')}],\n`
}
ts += '}\n\nexport const PROTO_ENUMS: Record<string, Record<string, number>> = {\n'
for (const name of closureEnums) {
	const e = enums.get(name)
	ts += `\t${JSON.stringify(name)}: { ${[...e.values.entries()].map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(', ')} },\n`
}
ts += '}\n'
writeFileSync(join(here, '..', 'src', 'Hybrid', 'proto-schema.ts'), ts)

console.log(`gen-proto: ${closureTypes.size} types, ${closureEnums.size} enums in closure of ${ROOTS.join(', ')}`)
