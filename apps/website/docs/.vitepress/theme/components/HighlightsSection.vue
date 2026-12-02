<script setup lang="ts">
import type { Component } from 'vue'
import { highlightActs, type HighlightAct as HighlightActData } from '../data/highlights'
import AccountLedger from './AccountLedger.vue'
import CommandMCPMap from './CommandMCPMap.vue'
import HighlightAct from './HighlightAct.vue'
import LocalDataMap from './LocalDataMap.vue'
import TaskBoard from './TaskBoard.vue'

const visuals: Record<HighlightActData['id'], Component> = {
  accounts: AccountLedger,
  tasks: TaskBoard,
  commands: CommandMCPMap,
  local: LocalDataMap,
}
</script>

<template>
  <section class="highlights">
    <HighlightAct
      v-for="(act, index) in highlightActs"
      :key="act.id"
      :index="act.index"
      :kicker="act.kicker"
      :title="act.title"
      :body="act.body"
      :points="act.points"
      :note="act.note"
      :reverse="index % 2 === 1"
    >
      <template #visual>
        <component :is="visuals[act.id]" />
      </template>
    </HighlightAct>
  </section>
</template>
