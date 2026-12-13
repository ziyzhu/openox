package ai.openox.ox.runtime.conversations

enum class MessageComposeError(val errorDescription: String) {
    Unavailable("Ox on this device cannot present a text-message composer. Ask the user to compose the message in their messaging app."),
    NoPresenter("Couldn't open the message composer — no active window to present from."),
}
