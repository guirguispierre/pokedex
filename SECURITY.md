# Reporting a security or privacy issue

Use **Security → Report a vulnerability** on the GitHub repository if available. If that option is missing, open an issue asking for a private contact without including technical details. For personal data held by a particular bot deployment, contact that server's moderators privately.

Include the affected version or commit, the feature involved, expected behavior, and what you observed. Use synthetic examples. Keep real messages, Discord identifiers, access keys, service account files and raw logs out of public issues, screenshots and pull requests.

If a credential was shared, revoke or rotate it at the provider. Removing it from a later commit does not remove earlier copies.

## Running a public server

Read [Public server setup](README.md#public-server-setup) before deploying. Use a dedicated test server and database for development. Run `npm ci` and `npm test` without production credentials. Review generated replies, moderation settings, role permissions and approved links before making features available to members.
