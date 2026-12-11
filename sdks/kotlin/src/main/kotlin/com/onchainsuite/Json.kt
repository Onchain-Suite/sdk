package com.onchainsuite

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

internal fun parseJsonOrNull(text: String): JsonElement? =
    if (text.isBlank()) null else runCatching { Json.parseToJsonElement(text) }.getOrNull()

/** Plain Kotlin values (Map, List, String, Long, Double, Boolean, null) from JSON, for callers in Kotlin or Java. */
internal fun toPlain(e: JsonElement): Any? = when (e) {
    is JsonNull -> null
    is JsonObject -> e.mapValuesTo(LinkedHashMap()) { toPlain(it.value) }
    is JsonArray -> e.map(::toPlain)
    is JsonPrimitive -> when {
        e.isString -> e.content
        else -> e.booleanOrNull ?: e.longOrNull ?: e.doubleOrNull ?: e.content
    }
}

/** JSON from a caller's value: maps, iterables, arrays, strings, numbers, booleans, null, Instants and JsonElements. */
internal fun toJson(v: Any?): JsonElement = when (v) {
    null -> JsonNull
    is JsonElement -> v
    is String -> JsonPrimitive(v)
    is Boolean -> JsonPrimitive(v)
    is Number -> {
        val d = v.toDouble()
        require(d.isFinite()) { "JSON cannot hold $v" }
        JsonPrimitive(v)
    }
    is Char -> JsonPrimitive(v.toString())
    is Enum<*> -> JsonPrimitive(v.name)
    is Instant -> JsonPrimitive(isoMillis(v))
    is Map<*, *> -> JsonObject(v.entries.associate { (k, value) ->
        require(k is String) { "JSON object keys must be strings, got ${k?.let { it::class.simpleName }}" }
        k to toJson(value)
    })
    is Iterable<*> -> JsonArray(v.map(::toJson))
    is Array<*> -> JsonArray(v.map(::toJson))
    else -> throw IllegalArgumentException("${v::class.simpleName} is not JSON-encodable")
}

private val ISO_MILLIS = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

/** ISO 8601 UTC with milliseconds and Z, like JavaScript's toISOString. */
internal fun isoMillis(t: Instant): String = ISO_MILLIS.format(t)

/** Escapes like JSON.stringify: only ", \ and control characters below U+0020; the rest stays raw UTF-8. */
internal fun jsonString(s: String): String = buildString {
    append('"')
    for (c in s) {
        when (c) {
            '"' -> append("\\\"")
            '\\' -> append("\\\\")
            '\b' -> append("\\b")
            '\u000C' -> append("\\f")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> if (c < ' ') append("\\u%04x".format(c.code)) else append(c)
        }
    }
    append('"')
}
