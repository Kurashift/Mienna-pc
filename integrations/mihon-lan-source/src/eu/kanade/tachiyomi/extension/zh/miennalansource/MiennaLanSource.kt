package eu.kanade.tachiyomi.extension.zh.miennalansource

import android.app.Application
import android.content.SharedPreferences
import android.net.Uri
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.PreferenceScreen
import eu.kanade.tachiyomi.network.GET
import eu.kanade.tachiyomi.source.ConfigurableSource
import eu.kanade.tachiyomi.source.model.FilterList
import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.get

/**
 * Mienna PC 局域网直连源（适配 Mihon / Mihon Vienna）。
 * 依赖 Mienna PC 开启局域网访问后的 `/api/v1/*` REST API 与 Bearer Token 鉴权。
 */
class MiennaLanSource : HttpSource(), ConfigurableSource {

    override val name: String = "Mienna PC (LAN)"
    override val lang: String = "zh"
    override val supportsLatest: Boolean = true

    private val json = Json { ignoreUnknownKeys = true }

    private val preferences: SharedPreferences by lazy {
        Injekt.get<Application>().getSharedPreferences("source_$id", 0)
    }

    override val baseUrl: String
        get() = preferences.getString(PREF_BASE_URL, DEFAULT_BASE_URL)
            ?.trim()
            ?.trimEnd('/')
            .orEmpty()
            .ifEmpty { DEFAULT_BASE_URL }

    private val bearerToken: String
        get() = preferences.getString(PREF_TOKEN, "")?.trim().orEmpty()

    private val mobileMaxWidth: Int
        get() = preferences.getString(PREF_MAX_WIDTH, "1280")?.toIntOrNull() ?: 1280

    override fun headersBuilder(): Headers.Builder {
        val builder = super.headersBuilder()
        if (bearerToken.isNotEmpty()) {
            builder.add("Authorization", "Bearer $bearerToken")
        }
        return builder
    }

    override val client: OkHttpClient
        get() = network.client.newBuilder()
            .addInterceptor { chain ->
                val req = chain.request()
                val next = if (bearerToken.isNotEmpty() && req.header("Authorization") == null) {
                    req.newBuilder().header("Authorization", "Bearer $bearerToken").build()
                } else {
                    req
                }
                chain.proceed(next)
            }
            .build()

    // ============================================================
    // 书架浏览 / 最新 / 搜索
    // ============================================================

    override fun popularMangaRequest(page: Int): Request {
        val offset = (page - 1) * PAGE_SIZE
        val url = "$baseUrl/api/v1/works".toHttpUrl().newBuilder()
            .addQueryParameter("sort", "recent_read_desc")
            .addQueryParameter("limit", PAGE_SIZE.toString())
            .addQueryParameter("offset", offset.toString())
            .build()
        return GET(url.toString(), headers)
    }

    override fun popularMangaParse(response: Response): MangasPage = parseWorksPage(response)

    override fun latestUpdatesRequest(page: Int): Request {
        val offset = (page - 1) * PAGE_SIZE
        val url = "$baseUrl/api/v1/works".toHttpUrl().newBuilder()
            .addQueryParameter("sort", "updated_desc")
            .addQueryParameter("limit", PAGE_SIZE.toString())
            .addQueryParameter("offset", offset.toString())
            .build()
        return GET(url.toString(), headers)
    }

    override fun latestUpdatesParse(response: Response): MangasPage = parseWorksPage(response)

    override fun searchMangaRequest(page: Int, query: String, filters: FilterList): Request {
        val offset = (page - 1) * PAGE_SIZE
        val url = "$baseUrl/api/v1/works".toHttpUrl().newBuilder()
            .addQueryParameter("q", query.trim())
            .addQueryParameter("sort", "updated_desc")
            .addQueryParameter("limit", PAGE_SIZE.toString())
            .addQueryParameter("offset", offset.toString())
            .build()
        return GET(url.toString(), headers)
    }

    override fun searchMangaParse(response: Response): MangasPage = parseWorksPage(response)

    private fun parseWorksPage(response: Response): MangasPage {
        val payload = json.decodeFromString<WorksListDto>(response.body.string())
        val mangas = payload.items.map { work ->
            SManga.create().apply {
                url = "/api/v1/works/${work.id}"
                title = work.displayTitle
                author = work.artist
                artist = work.artist
                thumbnail_url = appendToken("$baseUrl/api/v1/covers/${work.id}?v=${work.coverVersion}")
            }
        }
        val hasNext = payload.items.size >= PAGE_SIZE
        return MangasPage(mangas, hasNext)
    }

    // ============================================================
    // 作品详情与篇目列表
    // ============================================================

    override fun mangaDetailsRequest(manga: SManga): Request {
        return GET("$baseUrl${manga.url}", headers)
    }

    override fun mangaDetailsParse(response: Response): SManga {
        val detail = json.decodeFromString<WorkDetailDto>(response.body.string())
        val w = detail.work
        return SManga.create().apply {
            url = "/api/v1/works/${w.id}"
            title = w.displayTitle
            author = w.circle ?: w.artist
            artist = w.artist
            genre = detail.tags.joinToString(", ") { "${it.namespace}:${it.name}" }
            description = buildString {
                if (w.translatedTitle != null && w.translatedTitle != w.originalTitle) {
                    appendLine("原名：${w.originalTitle}")
                }
                appendLine("路径：${w.relPath}")
                append("篇数：${w.chapterCount} · 已读 ${w.readChapterCount}")
            }
            status = SManga.COMPLETED
            thumbnail_url = appendToken("$baseUrl/api/v1/covers/${w.id}?v=${w.coverVersion}")
        }
    }

    override fun chapterListRequest(manga: SManga): Request {
        return GET("$baseUrl${manga.url}/chapters", headers)
    }

    override fun chapterListParse(response: Response): List<SChapter> {
        val chapters = json.decodeFromString<List<ChapterDto>>(response.body.string())
        return chapters.mapIndexed { idx, ch ->
            SChapter.create().apply {
                url = "/api/v1/chapters/${ch.id}"
                name = ch.displayTitle
                chapter_number = (idx + 1).toFloat()
                date_upload = ch.updatedAt
            }
        }.reversed()
    }

    // ============================================================
    // 页面列表与移动端自适应缩放图流
    // ============================================================

    override fun pageListRequest(chapter: SChapter): Request {
        return GET("$baseUrl${chapter.url}/pages", headers)
    }

    override fun pageListParse(response: Response): List<Page> {
        val data = json.decodeFromString<ChapterPagesDto>(response.body.string())
        val chapterId = data.chapter.id
        return data.pages.map { page ->
            val rawUrl = if (mobileMaxWidth > 0) {
                "$baseUrl/api/v1/chapters/$chapterId/pages/${page.index}?max_width=$mobileMaxWidth&format=webp"
            } else {
                "$baseUrl/api/v1/chapters/$chapterId/pages/${page.index}"
            }
            Page(page.index, "", appendToken(rawUrl))
        }
    }

    override fun imageUrlParse(response: Response): String = ""

    /**
     * 供 Mihon Vienna 阅读器翻页时实时回写电脑端进度。
     */
    fun pushChapterProgress(chapterId: Long, readPage: Int, isRead: Boolean? = null): Boolean {
        val payload = buildString {
            append("""{"read_page":$readPage""")
            if (isRead != null) append(""","is_read":$isRead""")
            append("}")
        }
        val req = Request.Builder()
            .url("$baseUrl/api/v1/chapters/$chapterId/progress")
            .headers(headers)
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
            .build()
        return client.newCall(req).execute().use { it.isSuccessful }
    }

    // ============================================================
    // 扩展配置界面（支持直接粘贴 mienna://pair?... 扫码链接）
    // ============================================================

    override fun setupPreferenceScreen(screen: PreferenceScreen) {
        EditTextPreference(screen.context).apply {
            key = PREF_PAIR_URI
            title = "扫码 / 粘贴配对链接 (mienna://pair)"
            summary = "粘贴电脑端生成的配对链接，将自动填入服务器地址与 Bearer Token"
            setOnPreferenceChangeListener { _, newValue ->
                applyPairUri(newValue as String)
                true
            }
        }.also(screen::addPreference)

        EditTextPreference(screen.context).apply {
            key = PREF_BASE_URL
            title = "Mienna PC 局域网地址"
            summary = baseUrl
            setDefaultValue(DEFAULT_BASE_URL)
        }.also(screen::addPreference)

        EditTextPreference(screen.context).apply {
            key = PREF_TOKEN
            title = "Bearer Token"
            summary = if (bearerToken.isEmpty()) "未配置" else "已配置 (${bearerToken.take(6)}…)"
        }.also(screen::addPreference)

        ListPreference(screen.context).apply {
            key = PREF_MAX_WIDTH
            title = "移动端图流缩放宽度"
            entries = arrayOf("原图直出", "1600px (WebP)", "1280px (WebP 推荐)", "960px (省流量 WebP)")
            entryValues = arrayOf("0", "1600", "1280", "960")
            setDefaultValue("1280")
            summary = "%s"
        }.also(screen::addPreference)
    }

    private fun applyPairUri(rawUri: String) {
        val uri = Uri.parse(rawUri.trim())
        if (uri.scheme != "mienna" || uri.host != "pair") return
        val host = uri.getQueryParameter("host") ?: return
        val port = uri.getQueryParameter("port") ?: "14280"
        val token = uri.getQueryParameter("token") ?: return
        preferences.edit()
            .putString(PREF_BASE_URL, "http://$host:$port")
            .putString(PREF_TOKEN, token)
            .apply()
    }

    private fun appendToken(url: String): String {
        if (bearerToken.isEmpty()) return url
        val sep = if (url.contains('?')) '&' else '?'
        return "$url${sep}token=$bearerToken"
    }

    companion object {
        private const val PAGE_SIZE = 60
        private const val DEFAULT_BASE_URL = "http://192.168.1.100:14280"
        private const val PREF_PAIR_URI = "mienna_pair_uri"
        private const val PREF_BASE_URL = "mienna_base_url"
        private const val PREF_TOKEN = "mienna_bearer_token"
        private const val PREF_MAX_WIDTH = "mienna_mobile_max_width"
    }
}

@Serializable
private data class WorksListDto(
    val items: List<WorkDto>,
    val total: Long,
)

@Serializable
private data class WorkDto(
    val id: Long,
    @SerialName("sync_uid") val syncUid: String,
    @SerialName("rel_path") val relPath: String,
    @SerialName("original_title") val originalTitle: String,
    @SerialName("translated_title") val translatedTitle: String? = null,
    @SerialName("display_title") val displayTitle: String,
    val artist: String? = null,
    val circle: String? = null,
    @SerialName("chapter_count") val chapterCount: Long = 0,
    @SerialName("read_chapter_count") val readChapterCount: Long = 0,
    @SerialName("cover_version") val coverVersion: Long = 0,
)

@Serializable
private data class TagDto(
    val namespace: String,
    val name: String,
)

@Serializable
private data class WorkDetailDto(
    val work: WorkDto,
    val tags: List<TagDto> = emptyList(),
)

@Serializable
private data class ChapterDto(
    val id: Long,
    @SerialName("display_title") val displayTitle: String,
    @SerialName("updated_at") val updatedAt: Long = 0,
)

@Serializable
private data class PageDto(
    val index: Int,
)

@Serializable
private data class ChapterPagesDto(
    val chapter: ChapterDto,
    val pages: List<PageDto>,
)
