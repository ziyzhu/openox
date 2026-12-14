package ai.openox.ox.runtime.conversations.functions

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.user namespace, as iOS OxUser. */
object OxUser : OxFunction("user", listOf("ox.user.choose", "ox.user.input", "ox.user.follow", "ox.user.progress"))
