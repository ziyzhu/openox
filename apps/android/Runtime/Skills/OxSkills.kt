package ai.openox.ox.runtime.skills

import ai.openox.ox.runtime.vm.OxFunction

/** The ox.skill namespace, as iOS OxSkills. ox.skill.run reads and runs the skill script inside the VM. */
object OxSkills : OxFunction("skill", listOf("ox.skill.share", "ox.skill.run"))
