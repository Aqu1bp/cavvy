// The phone's links to its machines (see ../../../../../../index.ts), as on iOS:
// - SSH to a server, with the phone's own ed25519 key (its seed sealed by a key
//   in the Android Keystore, never leaving the phone), the server's identity
//   checked against the keys the Mac gave, an exec for the sign-in code, and a
//   port on the phone's loopback forwarded to Cavvy's port there.
// - TLS to the Mac over the Wi-Fi, taking only the certificate it was paired
//   with (its SHA-256), offered as a port on the phone's loopback.

package app.cavvy.link

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.jcraft.jsch.HostKey
import com.jcraft.jsch.HostKeyRepository
import com.jcraft.jsch.Identity
import com.jcraft.jsch.JSch
import com.jcraft.jsch.JSchException
import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.Session
import com.jcraft.jsch.UserInfo
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlin.concurrent.thread

class LinkException(code: String, message: String) : CodedException(code, message, null)

private fun sshString(b: ByteArray): ByteArray {
    val n = b.size
    return byteArrayOf((n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte()) + b
}

private val ED25519 = "ssh-ed25519".toByteArray()

// MARK: - The phone's key

object PhoneKey {
    private const val ALIAS = "app.cavvy.link.seal"
    private const val PREFS = "app.cavvy.link"
    private const val ENTRY = "ssh-ed25519"

    /** The Keystore key that seals the seed: made on the phone, and it can't leave. */
    private fun seal(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private var cached: Ed25519PrivateKeyParameters? = null

    @Synchronized
    fun load(ctx: Context): Ed25519PrivateKeyParameters {
        cached?.let { return it }
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val key = seal()
        prefs.getString(ENTRY, null)?.let { stored ->
            try {
                val raw = Base64.decode(stored, Base64.NO_WRAP)
                val c = Cipher.getInstance("AES/GCM/NoPadding")
                c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw, 0, 12))
                return Ed25519PrivateKeyParameters(c.doFinal(raw, 12, raw.size - 12), 0).also { cached = it }
            } catch (_: Exception) {
                // Sealed by a Keystore key this phone no longer has: a new key, which the Mac hands out again.
            }
        }
        val seed = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key)
        val sealed = c.iv + c.doFinal(seed)
        if (!prefs.edit().putString(ENTRY, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) throw LinkException("key", "Couldn't keep this phone's key.")
        return Ed25519PrivateKeyParameters(seed, 0).also { cached = it }
    }

    fun blob(key: Ed25519PrivateKeyParameters): ByteArray = sshString(ED25519) + sshString(key.generatePublicKey().encoded)

    fun publicLine(ctx: Context): String = "ssh-ed25519 ${Base64.encodeToString(blob(load(ctx)), Base64.NO_WRAP)} cavvy-phone"
}

/** The phone's key as JSch signs with it: ed25519 through Bouncy Castle. */
class PhoneIdentity(private val key: Ed25519PrivateKeyParameters) : Identity {
    override fun setPassphrase(passphrase: ByteArray?) = true
    override fun getPublicKeyBlob(): ByteArray = PhoneKey.blob(key)
    override fun getSignature(data: ByteArray): ByteArray {
        val s = Ed25519Signer()
        s.init(true, key)
        s.update(data, 0, data.size)
        return sshString(ED25519) + sshString(s.generateSignature())
    }
    override fun getSignature(data: ByteArray, alg: String): ByteArray = getSignature(data)
    @Deprecated("JSch's") override fun decrypt() = true
    override fun getAlgName() = "ssh-ed25519"
    override fun getName() = "cavvy-phone"
    override fun isEncrypted() = false
    override fun clear() {}
}

// MARK: - SSH

/** Only the host keys the Mac gave for this server. */
class GivenHostKeys(lines: List<String>) : HostKeyRepository {
    val keys: List<Pair<String, ByteArray>> = lines.mapNotNull { line ->
        val parts = line.trim().split(Regex("\\s+"))
        if (parts.size < 2) return@mapNotNull null
        try {
            parts[0] to Base64.decode(parts[1], Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    @Volatile var mismatch = false

    override fun check(host: String?, key: ByteArray?): Int {
        if (key != null && keys.any { it.second.contentEquals(key) }) return HostKeyRepository.OK
        mismatch = true
        return HostKeyRepository.CHANGED
    }
    override fun add(hostkey: HostKey?, ui: UserInfo?) {}
    override fun remove(host: String?, type: String?) {}
    override fun remove(host: String?, type: String?, key: ByteArray?) {}
    override fun getKnownHostsRepositoryID() = "cavvy"
    override fun getHostKey(): Array<HostKey> = arrayOf()
    override fun getHostKey(host: String?, type: String?): Array<HostKey> = arrayOf()
}

// MARK: - TLS to the Mac

class TlsForward(private val pin: String, private val port: Int) {
    @Volatile var wrongCert = false
    private var host = ""
    private var server: ServerSocket? = null
    private val sockets: MutableSet<Socket> = ConcurrentHashMap.newKeySet()

    private val tls: SSLContext = SSLContext.getInstance("TLS").apply {
        val pinned = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("not a server")
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("no certificate")
                val fp = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(leaf.encoded), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
                if (fp != pin) {
                    wrongCert = true
                    throw CertificateException("not the paired certificate")
                }
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
        }
        init(null, arrayOf<TrustManager>(pinned), SecureRandom())
    }

    private fun dial(h: String, timeoutMs: Int): SSLSocket {
        val raw = Socket()
        try {
            raw.connect(InetSocketAddress(h, port), timeoutMs)
            raw.tcpNoDelay = true
            raw.keepAlive = true
            val s = tls.socketFactory.createSocket(raw, h, port, true) as SSLSocket
            s.soTimeout = timeoutMs
            s.startHandshake()
            s.soTimeout = 0
            return s
        } catch (e: Exception) {
            runCatching { raw.close() }
            throw e
        }
    }

    /**
     * The first of [hosts] that answers with the paired certificate. All are tried at once: an address the Mac had
     * on another network gets no answer until the timeout, and mustn't hold up the one it has now.
     */
    private fun probe(hosts: List<String>, timeoutMs: Int): String? {
        val answers = LinkedBlockingQueue<Pair<String, Boolean>>()
        for (h in hosts) thread(name = "cavvy-tls-probe", isDaemon = true) {
            answers.put(h to runCatching { dial(h, timeoutMs).close() }.isSuccess)
        }
        // Each try ends by itself (dial has its own timeouts): the ones that lose close their socket when they do.
        repeat(hosts.size) {
            val (h, ok) = answers.take()
            if (ok) return h
        }
        return null
    }

    fun start(hosts: List<String>, timeoutMs: Int): Int {
        host = probe(hosts, timeoutMs) ?: throw (if (wrongCert) LinkException("wrong-certificate", "Something else answered at the Mac's address.") else LinkException("unreachable", "Can't reach the Mac."))
        val ss = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        server = ss
        thread(name = "cavvy-tls-accept", isDaemon = true) {
            while (!ss.isClosed) {
                val inbound = try {
                    ss.accept()
                } catch (_: IOException) {
                    break
                }
                thread(name = "cavvy-tls", isDaemon = true) { bridge(inbound) }
            }
        }
        return ss.localPort
    }

    private fun bridge(inbound: Socket) {
        val outbound = try {
            dial(host, 10_000)
        } catch (_: Exception) {
            runCatching { inbound.close() }
            return
        }
        inbound.tcpNoDelay = true
        sockets += inbound
        sockets += outbound
        val close = {
            runCatching { inbound.close() }
            runCatching { outbound.close() }
            sockets -= inbound
            sockets -= outbound
        }
        thread(name = "cavvy-tls-up", isDaemon = true) {
            pump(inbound.getInputStream(), outbound.getOutputStream())
            close()
        }
        pump(outbound.getInputStream(), inbound.getOutputStream())
        close()
    }

    private fun pump(from: InputStream, to: OutputStream) {
        val buf = ByteArray(65536)
        try {
            while (true) {
                val n = from.read(buf)
                if (n < 0) return
                to.write(buf, 0, n)
                to.flush()
            }
        } catch (_: IOException) {
        }
    }

    fun stop() {
        runCatching { server?.close() }
        server = null
        for (s in sockets) runCatching { s.close() }
        sockets.clear()
    }
}

// MARK: - The module

class CavvyLinkModule : Module() {
    private val ssh = ConcurrentHashMap<String, Session>()
    private val tls = ConcurrentHashMap<String, TlsForward>()

    private val context: Context
        get() = appContext.reactContext ?: throw LinkException("closed", "Cavvy isn't running.")

    override fun definition() = ModuleDefinition {
        Name("CavvyLink")
        Events("closed")

        AsyncFunction("publicKey") Coroutine { ->
            withContext(Dispatchers.IO) { PhoneKey.publicLine(context) }
        }

        AsyncFunction("sshConnect") Coroutine { id: String, host: String, port: Int, user: String, hostKeys: List<String>, timeoutMs: Int ->
            withContext(Dispatchers.IO) {
                ssh[id]?.let { if (it.isConnected) return@withContext }
                val given = GivenHostKeys(hostKeys)
                val jsch = JSch()
                jsch.addIdentity(PhoneIdentity(PhoneKey.load(context)), null)
                jsch.hostKeyRepository = given
                val s = jsch.getSession(user, host, port)
                s.setConfig("StrictHostKeyChecking", "yes")
                s.setConfig("PreferredAuthentications", "publickey")
                // Ask only for the kinds of host key the Mac gave, so the one offered is one this can check.
                val kinds = given.keys.map { it.first }.distinct()
                if (kinds.isNotEmpty()) s.setConfig("server_host_key", kinds.joinToString(","))
                s.setConfig("PubkeyAcceptedAlgorithms", "ssh-ed25519")
                s.serverAliveInterval = 15_000
                s.serverAliveCountMax = 3
                try {
                    s.connect(timeoutMs)
                } catch (e: JSchException) {
                    s.disconnect()
                    val msg = e.message ?: ""
                    throw when {
                        given.mismatch -> LinkException("host-key-changed", "The server's identity changed.")
                        msg.startsWith("Auth fail") || msg.startsWith("Auth cancel") -> LinkException("refused-key", "The server didn't take this phone's key.")
                        e.cause is SocketTimeoutException || msg.contains("timeout", ignoreCase = true) -> LinkException("unreachable", "Can't reach $host: no answer.")
                        else -> LinkException("unreachable", "Can't reach $host: $msg")
                    }
                }
                ssh.put(id, s)?.disconnect()
            }
        }

        AsyncFunction("sshExec") Coroutine { id: String, command: String, timeoutMs: Int ->
            val s = ssh[id]?.takeIf { it.isConnected } ?: throw LinkException("closed", "Not connected.")
            withContext(Dispatchers.IO) {
                val ch = try {
                    s.openChannel("exec") as ChannelExec
                } catch (e: JSchException) {
                    throw LinkException("closed", e.message ?: "The connection closed.")
                }
                val out = ByteArrayOutputStream()
                val err = ByteArrayOutputStream()
                ch.setCommand(command)
                ch.setInputStream(null)
                ch.setOutputStream(out)
                ch.setErrStream(err)
                val end = System.currentTimeMillis() + timeoutMs
                try {
                    ch.connect(timeoutMs)
                    while (!ch.isClosed) {
                        if (System.currentTimeMillis() > end) throw LinkException("timeout", "The server didn't answer in time.")
                        if (!s.isConnected) throw LinkException("closed", "The connection closed.")
                        delay(25)
                    }
                } catch (e: JSchException) {
                    throw LinkException("closed", e.message ?: "The connection closed.")
                } finally {
                    ch.disconnect()
                }
                mapOf("code" to ch.exitStatus, "stdout" to out.toString(Charsets.UTF_8.name()), "stderr" to err.toString(Charsets.UTF_8.name()))
            }
        }

        AsyncFunction("sshForward") Coroutine { id: String, host: String, port: Int ->
            val s = ssh[id]?.takeIf { it.isConnected } ?: throw LinkException("closed", "Not connected.")
            withContext(Dispatchers.IO) {
                try {
                    s.setPortForwardingL("127.0.0.1", 0, host, port)
                } catch (e: JSchException) {
                    throw LinkException("closed", e.message ?: "Couldn't open a local port.")
                }
            }
        }

        AsyncFunction("sshClose") Coroutine { id: String ->
            withContext(Dispatchers.IO) { ssh.remove(id)?.disconnect() }
            Unit
        }

        AsyncFunction("tlsForward") Coroutine { id: String, hosts: List<String>, port: Int, pin: String, timeoutMs: Int ->
            tls.remove(id)?.stop()
            val f = TlsForward(pin, port)
            val local = withContext(Dispatchers.IO) { f.start(hosts, timeoutMs) }
            tls.put(id, f)?.stop()
            local
        }

        AsyncFunction("tlsClose") Coroutine { id: String ->
            tls.remove(id)?.stop()
            Unit
        }

        OnDestroy {
            for (s in ssh.values) s.disconnect()
            ssh.clear()
            for (f in tls.values) f.stop()
            tls.clear()
        }
    }
}
