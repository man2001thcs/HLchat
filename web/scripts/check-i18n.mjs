import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const web = fileURLToPath(new URL('../', import.meta.url));
const configPath = web + 'tsconfig.json';
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const options = ts.parseJsonConfigFileContent(config.config, ts.sys, web);
const program = ts.createProgram(options.fileNames, options.options);
const checker = program.getTypeChecker();
const languages = ['vi', 'en', 'zh'];
const dictionaries = Object.fromEntries(await Promise.all(languages.map(async lang => {
  const { [lang]: dictionary } = await import('../src/i18n/' + lang + '.ts');
  return [lang, dictionary];
})));

function flatten(dict, prefix = '') {
  return Object.entries(dict).flatMap(([key, value]) =>
    typeof value === 'string' ? [prefix + key] : flatten(value, prefix + key + '.'));
}

function collectUsedKeys(known) {
  const used = new Set();
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(web + 'src/') || /\/i18n\/(?!index\.ts$)|\/emoji\//.test(file.fileName)) continue;
    function visit(node) {
      // Also collect the literals that feed typed lookups such as error and preference maps.
      if (ts.isStringLiteralLike(node) && known.has(node.text)) used.add(node.text);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        const key = node.arguments[name === 'translate' ? 1 : 0];
        if ((name === 't' || name === 'translate') && key) {
          if (ts.isStringLiteralLike(key)) used.add(key.text);
          if (ts.isTemplateExpression(key)) {
            const type = checker.getTypeAtLocation(key);
            for (const option of type.isUnion() ? type.types : [type]) {
              if (option.isStringLiteral()) used.add(option.value);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return [...used].sort();
}

const used = collectUsedKeys(new Set(languages.flatMap(lang => flatten(dictionaries[lang]))));
for (const lang of languages) {
  const actual = flatten(dictionaries[lang]).sort();
  assert.deepEqual(actual, used, 'Translation keys differ for ' + lang);
}
console.log('Translation keys match in vi, en and zh (' + used.length + ' keys).');
