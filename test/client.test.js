import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('client module registers a video document renderer', () => {
  let loaded;
  const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load(module) { loaded = module; } } },
    document: { baseURI: 'http://localhost/' },
    URL,
  });
  assert.equal(loaded.id, '@local/video-generator-sync');
  const React = {
    createElement() { return null; },
    useMemo(fn) { return fn(); },
    useState(value) { return [value, () => {}]; },
    useEffect() {},
  };
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react');
    return React;
  });
  assert.deepEqual(Array.from(plugin.inject), ['documentPreviews', 'slots', 'locale']);
  const definitions = [];
  const components = [];
  const dictionaries = [];
  const ctx = {
    effect(fn) { return fn(); },
    locale: {
      bind() { return (key) => key; },
      register(name, value) { dictionaries.push({ name, value }); return () => {}; },
    },
    documentPreviews: {
      register(definition) { definitions.push(definition); return () => {}; },
    },
    slots: {
      inject(name, fn) { assert.equal(name, 'sidebar.right.tab.document'); return fn(); },
      register(definition, component) { components.push({ definition, component }); return () => {}; },
    },
  };
  plugin.apply(ctx);
  assert.equal(definitions.length, 1);
  assert.equal(definitions[0].loading, 'renderer');
  assert.deepEqual(Array.from(definitions[0].extensions), ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'ogg']);
  assert.deepEqual(Array.from(definitions[0].binaryExtensions), Array.from(definitions[0].extensions));
  assert.equal(components.length, 1);
  assert.equal(components[0].definition.key, definitions[0].id);
  assert.equal(typeof components[0].component, 'function');
  assert.equal(dictionaries.length, 1);
  assert.ok(dictionaries[0].value.en.title);
  assert.ok(dictionaries[0].value.zh.title);
});
