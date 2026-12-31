const { searchIssues, schema: searchIssuesSchema } = require('./searchIssues');
const { getStatus, schema: getStatusSchema } = require('./getStatus');
const { readChannel, schema: readChannelSchema } = require('./readChannel');

const HANDLERS = {
  search_issues: searchIssues,
  get_poke_status: getStatus,
  read_channel_context: readChannel,
};

const TOOL_SCHEMAS = [
  searchIssuesSchema,
  getStatusSchema,
  readChannelSchema,
];

async function dispatch(name, args, ctx) {
  if (!Object.hasOwn(HANDLERS, name)) return { error: 'unknown_tool' };
  const handler = HANDLERS[name];
  try {
    return await handler(args || {}, ctx || {});
  } catch {
    return { error: 'tool_threw' };
  }
}

module.exports = { TOOL_SCHEMAS, dispatch, HANDLERS };
