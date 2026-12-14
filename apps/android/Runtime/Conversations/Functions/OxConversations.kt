package ai.openox.ox.runtime.conversations.functions

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.conversation namespace, as iOS OxConversations. */
object OxConversations : OxFunction("conversation", listOf(
    "ox.conversation.rename", "ox.conversation.start", "ox.conversation.send", "ox.conversation.wait", "ox.conversation.search",
    "ox.conversation.stop", "ox.conversation.children", "ox.conversation.model", "ox.conversation.setModel", "ox.conversation.delete",
))
