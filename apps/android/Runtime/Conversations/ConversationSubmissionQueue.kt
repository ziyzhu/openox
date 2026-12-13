package ai.openox.ox.runtime.conversations

class ConversationSubmissionQueue {
    data class Submission(val id: SubmissionID, val text: String, val attachments: List<String>)

    var submissions: List<Submission> = emptyList()
        private set

    val isEmpty: Boolean get() = submissions.isEmpty()
    val count: Int get() = submissions.size
    val next: Submission? get() = submissions.firstOrNull()

    fun append(submission: Submission) {
        submissions = submissions + submission
    }

    fun submission(id: String): Submission? = submissions.firstOrNull { it.id.rawValue == id }

    fun take(id: SubmissionID): Submission? = submissions.firstOrNull { it.id == id }?.also { taken -> submissions = submissions - taken }

    fun drain(): List<Submission> = submissions.also { submissions = emptyList() }
}
