const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { normalizeEntry, data, execute, handleChangelogButton } = require('../src/commands/changelog');
const { version } = require('../package.json');

describe('changelog booklet renderer', () => {
  test('command data builds', () => {
    assert.equal(data.toJSON().name, 'changelog');
  });

  test('normalizeEntry renders booklet entry with sections in order', () => {
    const n = normalizeEntry({
      version: '9.9.9',
      date: '2026-05-22',
      headline: 'Test headline.',
      sections: {
        new: ['x'],
        changed: ['y'],
        fixed: ['z'],
        internal: ['i'],
      },
    });
    assert.equal(n.version, '9.9.9');
    assert.match(n.dateStr, /May 2026/);
    assert.equal(n.headline, 'Test headline.');
    const names = n.sectionFields.map(f => f.name);
    assert.deepEqual(names, ['✨ New', '🔧 Changed', '🐛 Fixed', '🛠️ Internal']);
  });

  test('legacy entry with `changes` renders one What changed field', () => {
    const n = normalizeEntry({ version: '1.0.0', date: '2026-01-01', changes: ['a', 'b'] });
    assert.equal(n.sectionFields.length, 1);
    assert.equal(n.sectionFields[0].name, '📝 What changed');
    assert.match(n.sectionFields[0].value, /• a/);
    assert.match(n.sectionFields[0].value, /• b/);
  });

  test('handles entry with no headline and no sections gracefully', () => {
    const n = normalizeEntry({ version: '1.0.0', date: '2026-01-01' });
    assert.equal(n.headline, null);
    assert.deepEqual(n.sectionFields, []);
  });

  test('splits long sections into Discord fields without dropping historical bullets', () => {
    const long = Array.from({ length: 50 }, (_, i) => `item ${i} ` + 'x'.repeat(30));
    const n = normalizeEntry({ version: '1.0.0', date: '2026-01-01', sections: { new: long } });
    assert.ok(n.sectionFields.length > 1);
    assert.ok(n.sectionFields.every(f => f.value.length <= 1024));
    const bullets = n.sectionFields.flatMap(f => f.value.split('\n').filter(line => line !== '…'));
    assert.deepEqual(bullets, long.map(item => `• ${item}`));
  });

  test('every page separates the recorded release from the running package version', async () => {
    let response;
    const update = payload => { response = payload; };
    await execute({ options: { getBoolean: () => false }, reply: update });
    assert.equal(response.flags, MessageFlags.Ephemeral);
    const count = Number(response.components[0].toJSON().components[2].label.split('/')[1]);
    const versions = new Set();
    for (let page = 0; page < count; page++) {
      const [embed] = response.embeds;
      const { title, footer, fields } = embed.toJSON();
      versions.add(title);
      assert.equal(footer.text, `Page ${page + 1} of ${count} • Running Pokedex v${version}`);
      assert.ok(embed.length <= 6000 && fields.every(f => f.value.length <= 1024));
      const next = response.components[0].toJSON().components[3];
      assert.equal(next.disabled, page === count - 1);
      if (!next.disabled) await handleChangelogButton({ customId: next.custom_id, update });
    }
    assert.equal(versions.size, count);
    assert.ok([...versions].some(title => title.includes('v2.14.1')));
    assert.ok([...versions].some(title => title.includes('v1.0.0')));
  });
});
