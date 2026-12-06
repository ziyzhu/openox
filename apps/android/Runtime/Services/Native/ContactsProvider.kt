package ai.openox.ox.runtime.services.native

import android.content.Context
import android.provider.ContactsContract
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Looks up contacts by name for phone numbers and emails, as iOS ContactsProvider. */
class ContactsProvider(private val context: Context) {
    class ContactsError(message: String) : Exception(message)

    data class Match(val name: String, val number: String)

    private suspend fun authorize() {
        if (NativePermission.Contacts.request(context) != NativePermissionState.Granted) {
            throw ContactsError("Contacts access is off for Ox, so it can't look up who to text. Ask the user to allow it in Settings › Apps › Ox › Permissions › Contacts, or to give you the phone number directly.")
        }
    }

    suspend fun resolve(name: String): List<Match> {
        authorize()
        return cards(name).flatMap { card -> card.second.map { Match(card.first, it) } }
    }

    suspend fun search(query: String): JsonArray {
        authorize()
        return JsonArray(cards(query).map { (name, phones, emails) ->
            buildJsonObject {
                put("name", name)
                putJsonArray("phones") { phones.forEach { add(it) } }
                putJsonArray("emails") { emails.forEach { add(it) } }
            }
        })
    }

    private suspend fun cards(query: String): List<Triple<String, List<String>, List<String>>> = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val ids = resolver.query(
            ContactsContract.Contacts.CONTENT_URI, arrayOf(ContactsContract.Contacts._ID, ContactsContract.Contacts.DISPLAY_NAME_PRIMARY),
            "${ContactsContract.Contacts.DISPLAY_NAME_PRIMARY} LIKE ?", arrayOf("%$query%"), null,
        )?.use { cursor -> buildList { while (cursor.moveToNext() && size < MAX_RESULTS) add(cursor.getLong(0) to (cursor.getString(1) ?: query)) } }.orEmpty()
        ids.map { (id, name) ->
            fun values(uri: android.net.Uri, column: String, owner: String) = resolver.query(uri, arrayOf(column), "$owner = ?", arrayOf(id.toString()), null)
                ?.use { cursor -> buildList { while (cursor.moveToNext()) cursor.getString(0)?.let(::add) } }.orEmpty()
            Triple(
                name,
                values(ContactsContract.CommonDataKinds.Phone.CONTENT_URI, ContactsContract.CommonDataKinds.Phone.NUMBER, ContactsContract.CommonDataKinds.Phone.CONTACT_ID),
                values(ContactsContract.CommonDataKinds.Email.CONTENT_URI, ContactsContract.CommonDataKinds.Email.ADDRESS, ContactsContract.CommonDataKinds.Email.CONTACT_ID),
            )
        }
    }

    private companion object {
        const val MAX_RESULTS = 25
    }
}
