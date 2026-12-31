# Testing Pokedex

Run the tests from the repository root with Node.js 22. CI also runs on Node.js 24.

```sh
npm ci
npm test
```

The suite uses Node’s built-in test runner. It runs without Discord, Firebase or OpenRouter credentials. Use a clean shell without production configuration. Some tests start a temporary HTTP server on the loopback interface.

## Focused checks

Run a single file or pass several files to the test runner.

```sh
node --test test/commandLoader.test.js test/metaCommands.test.js
node --test test/issueIntake.test.js test/forumFiling.test.js test/fileIssue.test.js test/storage.test.js
node --test test/triagePermissions.test.js test/interactions.test.js
node --test test/dashboard.test.js test/recipes.test.js
```

Use synthetic messages and reports. Shared Discord and Firestore fixtures live in [test/helpers](test/helpers). Stub external requests in the test that needs them. Include the failure path whenever a command confirms a write or delivery.

These tests cover command registration data, mocked interactions, storage behavior and local HTTP responses. Actual Discord permissions, deployed Firestore indexes and live model responses require separate verification in a test environment.
