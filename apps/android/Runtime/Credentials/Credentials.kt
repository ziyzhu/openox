package ai.openox.ox.runtime.credentials

import ai.openox.ox.diagnostics.OxLog
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class ProviderKeys(context: Context, store: String = "provider-keys") {
    private val preferences = context.getSharedPreferences(store, Context.MODE_PRIVATE)

    fun has(providerId: String): Boolean = preferences.contains(providerId)

    fun read(providerId: String): String? {
        val stored = preferences.getString(providerId, null)?.split(':') ?: return null
        if (stored.size != 2) return null
        return runCatching {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, Base64.decode(stored[0], Base64.NO_WRAP)))
            String(cipher.doFinal(Base64.decode(stored[1], Base64.NO_WRAP)), Charsets.UTF_8)
        }.onFailure { OxLog.error("providerKeys.read.failed", "provider" to providerId, "message" to it.message) }.getOrNull()
    }

    fun write(providerId: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        preferences.edit {
            putString(providerId, Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(sealed, Base64.NO_WRAP))
        }
    }

    fun remove(providerId: String) = preferences.edit { remove(providerId) }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "ox.provider-keys"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val TAG_BITS = 128
    }
}
