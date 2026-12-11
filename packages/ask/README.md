# Ask for Pi Durable

Give the agent one place to ask for decisions. A question can collect choices, free text and comments across several independent prompts.

By default, the agent waits for the answer. A steering question stays open while the agent continues reversible work. Its reply joins the current run at the next steering boundary or starts a run if the conversation is idle. Unanswered steering questions survive a restart. An interrupted waiting question closes.

For a manual step such as signing in, the agent opens a handoff. Only the authenticated user can confirm, decline or dismiss it.

## Attach a presentation

```sh
npm install @howaboua/pi-durable-ask@0.14.0
```

Select the component on conversations that can present questions. For catalogue activation, provide `askPresentation` from `@howaboua/pi-durable-ask/component`. Return true from `canPresent` only for conversations with an available route.

Use the component API's `watch(conversationId, context)` to display pending requests. Read its initial `value`, then call `start` to receive changes. Stop the watch on unmount. Send ordered answers through `reply` with source `"human"`. Use exact choice labels in `selections`, `other` for free text and `comment` for optional context. Empty `other` requests rephrasing. Send `{ dismissed: true }` to dismiss the question.

The host must authenticate the caller and authorise conversation access before exposing a question or accepting a reply. To let a worker's controller see and answer eligible questions, pass `api.peerMessages` to Agents through `extensionMessagesCapability` or its programmatic options. A host with more than one extension-message producer routes by extension identity.

Hosts with prompt commands can load the packaged `./prompts/fold` and `./prompts/grill` templates. Ask does not install a UI or command handler.
