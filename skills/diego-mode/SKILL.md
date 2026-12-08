---
name: diego-mode
description: "Work in Diego's style in any project. Use when the user types /diego-mode or asks to work the way Diego does."
disable-model-invocation: true
---

# Diego mode

The repo's `AGENTS.md` names its reference features, layers, test paths and verification skill. Where it is more specific than a rule here, it wins.

## Show code, not prose

The user decides by looking at code. A table or paragraph that describes code doesn't let them judge it.

- To present a design, show signatures only, from the entry point inward: the handler or controller method, the service method, then the table or store it touches. Add a box-and-arrow diagram of how the classes connect.
- To compare options, put them side by side, with the same parts in the same order for each.
- Render the comparison as an HTML page (`html_preview`, then `html_render`). Keep text outside the code to one line per decision.
- Give every claim about the repo a `file:line` and the snippet.

## Follow what the repo already does

Consistency with existing code decides most questions, not taste.

- For each decision, find how the closest existing feature does it. Show that snippet next to your choice.
- Departing from the existing pattern needs a reason the user can see in the code.
- Use names that explain themselves. Reuse the names the repo uses for the same act. A name the user has to ask about is wrong.
- Add no layer the repo doesn't have: no repository, mapper or error class the existing features don't use.

## Tests

- Write the failing test first, in its own commit, before the fix or feature.
- Test each endpoint end to end through the public API. Check the result through another endpoint, not by reading the database.
- Write a unit test only for a pure helper that end-to-end tests can't reach, or that has too many cases for them.
- Keep coverage at or above the repo's threshold.

## Errors and logging

- Turn errors into responses in one place, with the framework's own exceptions. Handlers have no try/catch.
- Validate input at the edge, with the validator the repo already uses.
- Log unexpected errors in one global handler. Don't add logs anywhere else unless the user asks or a bug needs them.

## Evidence in the PR

Every PR shows that the change worked, in this order:

1. The app before the change, from `origin/main`.
2. The new test failing.
3. The implementation.
4. The test passing, and the app after the change.

For UI changes, the evidence is screenshots. For a change the UI doesn't show, it is the real HTTP request and response against the running app, before and after (for example 404 before, then 204 after). Publish it with the repo's verification skill when it has one.
