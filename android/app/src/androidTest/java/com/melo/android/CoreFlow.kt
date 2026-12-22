package com.melo.android

/**
 * A main flow of the app that every pull request touching Android has to pass.
 * `node scripts/android.mjs core` runs only these; every emulator test, these
 * included, runs each night (.github/workflows/android.yml).
 */
@Retention(AnnotationRetention.RUNTIME)
@Target(AnnotationTarget.FUNCTION)
annotation class CoreFlow
