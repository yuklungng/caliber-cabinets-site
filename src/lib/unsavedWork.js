// Whether something on the admin panel is not saved yet. Small on purpose: the sign-out button asks it, and the production
// screens (loaded only when they are opened) set it.
// any: changes on their way or failed. drafts: how many fields hold something typed that was not sent.
export const unsavedWork = { any: false, drafts: 0 };
