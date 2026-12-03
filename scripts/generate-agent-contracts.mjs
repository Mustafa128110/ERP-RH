// Run when Server Action signatures change. This is build-time metadata only;
// TypeScript is never loaded by the WhatsApp runtime.
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile).config;
const parsed = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
const program = ts.createProgram(parsed.fileNames, parsed.options);
const checker = program.getTypeChecker();
const source = program.getSourceFile("lib/command-registry.ts");
const contracts = {};
function shape(type, depth = 0) {
  if (depth > 5) return {};
  if (type.isUnion()) {
    const members = type.types.filter(t => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    if (members.every(t => t.isStringLiteral())) return { type: "string", enum: members.map(t => t.value) };
    if (members.every(t => t.flags & ts.TypeFlags.BooleanLike)) return { type: "boolean" };
    return members.length === 1 ? shape(members[0], depth + 1) : { anyOf: members.map(t => shape(t, depth + 1)) };
  }
  if (type.flags & ts.TypeFlags.StringLike) return { type: "string" };
  if (type.flags & ts.TypeFlags.NumberLike) return { type: "number" };
  if (type.flags & ts.TypeFlags.BooleanLike) return { type: "boolean" };
  if (checker.isArrayType(type)) return { type: "array", items: shape(checker.getTypeArguments(type)[0], depth + 1) };
  if (type.flags & ts.TypeFlags.Object) {
    const properties = {}, required = [];
    for (const property of type.getProperties()) {
      if (property.name.startsWith("__")) continue;
      properties[property.name] = shape(checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? source), depth + 1);
      if (!(property.flags & ts.SymbolFlags.Optional)) required.push(property.name);
    }
    return { type: "object", properties, required };
  }
  return {};
}
for (const statement of source.statements) {
  if (!ts.isVariableStatement(statement)) continue;
  for (const declaration of statement.declarationList.declarations) {
    const group = declaration.name.getText();
    if (!["commandActions", "commandReads"].includes(group)) continue;
    const object = declaration.initializer.expression;
    for (const property of object.properties) {
      const name = property.name.text;
      const signature = checker.getTypeAtLocation(property.initializer).getCallSignatures()[0];
      const decl = signature.getDeclaration();
      const fileText = decl.getSourceFile().text;
      const formFields = [...new Set([...fileText.matchAll(/(?:\.get|\bopt|\bnum)\(\s*(?:formData\s*,\s*)?["']([^"']+)["']/g)].map(m => m[1]))];
      contracts[name] = {
        write: group === "commandActions",
        parameters: signature.parameters.map((p, i) => {
          const param = decl.parameters[i];
          const type = checker.getTypeOfSymbolAtLocation(p, param);
          const kind = p.name.startsWith("_prev") ? "state" : checker.typeToString(type) === "FormData" ? "form" : "value";
          return { name: p.name, kind, optional: !!param.questionToken || !!param.initializer, ...(kind === "value" ? { schema: shape(type) } : {}) };
        }),
        ...(formFields.length ? { formFields } : {}),
      };
    }
  }
}
const output = JSON.stringify(contracts, null, 2) + "\n";
const path = "lib/whatsapp-agent/action-contracts.json";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== output) throw new Error("WhatsApp action contracts are stale: node scripts/generate-agent-contracts.mjs");
} else writeFileSync(path, output);
console.log(`WhatsApp contracts: ${Object.keys(contracts).length} action/read signatures`);
