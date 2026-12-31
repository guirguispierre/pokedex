const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { canManageMessages } = require('../src/utils/permissions');
const { syncPendingWebhookMessage, processPendingDecision } = require('../src/services/mcpApproval');
const { fakeStaffChannel, fakeStaffGuild } = require('./helpers/staffChannels');

test('Manage Messages uses effective channel permissions and defaults to denying missing permissions', () => {
  const staff = new PermissionsBitField(PermissionFlagsBits.ManageMessages);
  const member = { permissions: staff };
  assert.equal(canManageMessages({ member }), true);
  assert.equal(canManageMessages({ member, memberPermissions: new PermissionsBitField() }), false);
  assert.equal(canManageMessages({ memberPermissions: staff }), true);
  assert.equal(canManageMessages({ member: {} }), false);
  assert.equal(canManageMessages({}), false);
});

test('MCP approvals and webhook replies stay in the configured private channel', async t => {
  const staff = fakeStaffChannel();
  const elsewhere = fakeStaffChannel({ id: 'other', name: 'general' });
  const guild = fakeStaffGuild({ channels: [staff, elsewhere] });
  const reply = t.mock.fn();
  for (const channel of [elsewhere, staff]) {
    if (channel === staff) staff.permissionsFor = () => ({ has: () => true });
    assert.equal(await syncPendingWebhookMessage({ channel, guild, reply }), false);
    for (const decision of ['approve', 'decline']) {
      const result = await processPendingDecision({ channel, guild, decision, issueId: 'pending' });
      assert.equal(result.ok, false);
      assert.match(result.error, /private triage channel/);
    }
  }
  assert.equal(reply.mock.callCount(), 0);
});
