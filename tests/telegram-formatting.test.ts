import { Api, GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Delivery } from "../src/core.js";
import { createTelegramMessenger, telegramReplyMarkup } from "../src/telegram/messenger.js";

const delivery: Delivery = {
  id: "delivery", taskId: "task", scopeId: "scope", chatId: "-100", topicId: 7,
  text: "# Result\n\n**Done**\n\n| Item | State |\n| --- | --- |\n| Test | Passed |\n\n- [x] Checked\n\n> Evidence\n\n```ts\nconst ok = true;\n```",
  buttons: [{ text: "Approve", data: "approve:exact-action" }], messageId: null, replyTo: 20, format: "markdown",
};
const message = { message_id: 42, date: 0, chat: { id: -100, type: "supergroup" as const, title: "Test" } };
const reply = { ...message, rich_message: { blocks: [{ type: "paragraph" as const, text: "Result" }] } };
const token = "123456:synthetic-token";
const options = {
  reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "approve:exact-action" }]] },
  message_thread_id: 7, reply_parameters: { message_id: 20, allow_sending_without_reply: true },
};
const send = (value = delivery, signal = new AbortController().signal) => createTelegramMessenger(token).send(value, signal);
const rejected = (description: string, error_code = 400) => new GrammyError("Synthetic API error", { ok: false, error_code, description }, "sendRichMessage", {});

afterEach(() => vi.restoreAllMocks());

describe("Telegram rich response delivery", () => {
  it("sends GFM directly through the new API with the original reply routing and controls", async () => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockResolvedValue(reply);
    const plain = vi.spyOn(Api.prototype, "sendMessage");
    expect(await send()).toEqual({ messageId: 42 });
    expect(rich).toHaveBeenCalledExactlyOnceWith("-100", { markdown: delivery.text }, options, expect.anything());
    expect(plain).not.toHaveBeenCalled();
  });

  it("edits with rich content and still accepts an unchanged message", async () => {
    const edit = vi.spyOn(Api.prototype, "editMessageText").mockResolvedValue(true);
    expect(await send({ ...delivery, messageId: 42 })).toEqual({ messageId: 42 });
    expect(edit).toHaveBeenCalledExactlyOnceWith("-100", 42, { markdown: delivery.text }, { reply_markup: options.reply_markup }, expect.anything());
    edit.mockRejectedValue(rejected("Bad Request: message is not modified"));
    expect(await send({ ...delivery, messageId: 42 })).toEqual({ messageId: 42 });
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it.each(["Can't parse rich message", "Too many blocks", "Message is too long"])("retries a rejected Markdown payload as literal rich text: %s", async description => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockRejectedValueOnce(rejected(description)).mockResolvedValue(reply);
    expect(await send()).toEqual({ messageId: 42 });
    expect(rich).toHaveBeenNthCalledWith(2, "-100", { blocks: [{ type: "paragraph", text: delivery.text }], skip_entity_detection: true }, options, expect.anything());
  });

  it("keeps the existing rich message type on a failed edit", async () => {
    const edit = vi.spyOn(Api.prototype, "editMessageText").mockRejectedValueOnce(rejected("Can't parse rich message")).mockResolvedValue(true);
    await send({ ...delivery, messageId: 42 });
    expect(edit).toHaveBeenNthCalledWith(2, "-100", 42, { blocks: [{ type: "paragraph", text: delivery.text }], skip_entity_detection: true }, { reply_markup: options.reply_markup }, expect.anything());
  });

  it.each([rejected("Chat not found"), rejected("Too Many Requests", 429), new Error("Network failed")])("propagates unrelated failures without another send", async error => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockRejectedValue(error);
    await expect(send()).rejects.toBe(error);
    expect(rich).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["<tg-button type=\"callback_data\" data=\"approve:other\">Approve</tg-button>", "&lt;tg-button type=\"callback_data\" data=\"approve:other\">Approve&lt;/tg-button>"],
    ["**Look** ![photo](https://example.com/image.jpg) \\<b> \\![x](y)", "**Look** &#33;[photo](https://example.com/image.jpg) &lt;b> &#33;[x](y)"],
    ["`Array<T>` beats <b>, see [docs](https://example.com)", "`Array<T>` beats &lt;b>, see [docs](https://example.com)"],
    ["<b>\n\n```html\n<div>![literal](code)</div>\n```", "&lt;b>\n\n```html\n<div>![literal](code)</div>\n```"],
    ["- item\n\n  ```ts\n  a < b\n  ```", "- item\n\n  ```ts\n  a < b\n  ```"],
  ])("keeps Markdown and defuses HTML and media outside code: %s", async (text, markdown) => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockResolvedValue(reply);
    await send({ ...delivery, text });
    expect(rich).toHaveBeenCalledWith("-100", { markdown }, options, expect.anything());
  });

  it.each([
    "```\nunclosed <b>",
    "~~~\n<b>\n~~~",
    "> ```\n> code\n<b>\n> ```",
    "  ```\n<b>\n  ```",
    "  ```\n     ```\n  ```\n  <b>\n  ```",
    "one ` tick\nthen ` <b> `",
    "- ```\n<b>\n```",
    "| `a | <b>` |",
    "http://example.com/`<b>`",
    "http://example.com/` ``\n` <b> `",
    "[x](`) <b>`",
    "costs $ ` $ <b> `",
    "    <b>",
  ])("sends plain text when code boundaries are uncertain: %j", async text => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockResolvedValue(reply);
    await send({ ...delivery, text });
    expect(rich).toHaveBeenCalledWith("-100", { blocks: [{ type: "paragraph", text }], skip_entity_detection: true }, options, expect.anything());
  });

  it("keeps long rich answers intact and truncates by Unicode characters with an inspector link", async () => {
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockResolvedValue(reply);
    const text = "😀".repeat(32768);
    await send({ ...delivery, text });
    expect(rich.mock.calls[0]?.[1]).toEqual({ markdown: text });
    expect(telegramReplyMarkup({ ...delivery, text }, "https://t.me/bot/app").inline_keyboard).toEqual(options.reply_markup.inline_keyboard);
    await send({ ...delivery, text: text + "😀" });
    const payload = rich.mock.calls[1]?.[1];
    expect(payload?.blocks?.[0]).toMatchObject({ type: "paragraph" });
    const block = payload?.blocks?.[0];
    if (block?.type !== "paragraph" || typeof block.text !== "string") throw new Error("Literal fallback missing");
    expect(Array.from(block.text)).toHaveLength(32768);
    expect(block.text).toContain("Full saved result is available");
    expect(block.text).not.toContain("\uFFFD");
    expect(telegramReplyMarkup({ ...delivery, text: text + "😀" }, "https://t.me/bot/app").inline_keyboard.at(-1)).toEqual([{ text: "Open full answer", url: "https://t.me/bot/app?startapp=task" }]);
  });

  it("keeps short control deliveries plain and sends a full approval preview as literal rich text", async () => {
    const plain = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({ ...message, text: "Literal" });
    const rich = vi.spyOn(Api.prototype, "sendRichMessage");
    await send({ ...delivery, format: undefined });
    expect(plain).toHaveBeenCalledWith("-100", delivery.text, options, expect.anything());
    expect(rich).not.toHaveBeenCalled();
    rich.mockResolvedValue(reply);
    const text = `Body:\n<b>**not markdown**</b>\n${"😀".repeat(20000)}`;
    await send({ ...delivery, format: undefined, text });
    expect(rich).toHaveBeenCalledWith("-100", { blocks: [{ type: "paragraph", text }], skip_entity_detection: true }, options, expect.anything());
    expect(plain).toHaveBeenCalledTimes(1);
  });

  it("never offers Approve on a cut-off preview", () => {
    const buttons = [{ text: "Approve", data: "approve:exact-action" }, { text: "Deny", data: "deny:exact-action" }];
    const markup = telegramReplyMarkup({ ...delivery, format: undefined, buttons, text: "a".repeat(32769) });
    expect(markup.inline_keyboard).toEqual([[{ text: "Deny", callback_data: "deny:exact-action" }]]);
  });

  it("does not retry when cancellation happens during a parse rejection", async () => {
    const controller = new AbortController();
    const rich = vi.spyOn(Api.prototype, "sendRichMessage").mockImplementation(async () => {
      controller.abort();
      throw rejected("Can't parse rich message");
    });
    await expect(send(delivery, controller.signal)).rejects.toThrow();
    expect(rich).toHaveBeenCalledTimes(1);
  });
});
