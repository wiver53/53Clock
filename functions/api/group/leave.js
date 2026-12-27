import { handleChat } from "../../_chatlib.js";
export async function onRequest(ctx) { return handleChat(ctx.request, ctx.env); }
