<script setup lang="ts">
import FeatureGrid from './FeatureGrid.vue'
import HighlightsSection from './HighlightsSection.vue'
import HomeHero from './HomeHero.vue'
import MoreHighlights from './MoreHighlights.vue'
import PhoneDemo from './PhoneDemo.vue'
import ScrollStory from './ScrollStory.vue'
import SiteFooter from './SiteFooter.vue'
</script>

<template>
  <div class="home-page">
    <HomeHero />
    <HighlightsSection />
    <ScrollStory />
    <FeatureGrid />
    <PhoneDemo />
    <MoreHighlights />
    <SiteFooter />
  </div>
</template>

<style scoped>
.home-page {
  overflow: clip;
}
</style>
