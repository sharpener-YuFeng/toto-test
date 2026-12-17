<img src="./dashboard/public/toto.svg" width="132" alt="Toto the turtle">

# Toto

[Projects and logs](docs/projects.md) · [Batches, versioned quality rules and evidence](docs/batch.md) · [AI workflows, document review and issue tracking](docs/review.md) · [Wiki spaces and attachments](docs/knowledge.md)

[中文说明](README.md)

A local test workbench for HTTP assertions and Chromium checks. Cases, data and step reports live in SQLite. AI generation, Jira issue lookup and Confluence page lookup are optional. The dashboard currently uses Chinese labels.

Use Node.js 22.16+ and npm. Run in the project root.

```sh
npm ci
npx playwright install chromium
npm run build
npm start
```

Open [the dashboard](http://127.0.0.1:4311/). In 用例与数据 (Cases), select either demo and click 运行用例 (Run). View steps in 报告证据 (Evidence). Both demos work with the built-in fixture on port 4310. No account is required.

Copy .env.example to .env for local overrides. TOTO_TARGET_URL changes the destination of all cases. Writes are disabled by default. Never expose this single-user service publicly. See [configuration](docs/configuration.md), [extensions](docs/extensions.md) and [security](SECURITY.md).

Stop the server before running `npm test` and `npm run smoke`. Use `npm run check` in a clean release tree. Toto is licensed under the [Apache License 2.0](LICENSE).

Saved cases carry a revision. Submit the original `_revision` when updating a case. A conflict returns HTTP 409. Write operations require a saved plan and explicit approval before dispatch. See [CLI and approval](docs/workflow.md). Browser actions support filling, clicking and checking text under read-only network restrictions.
