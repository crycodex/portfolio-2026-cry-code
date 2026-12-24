<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";
import { transitions } from "../../../animations";
import { t } from "../../../i18n/utils/translate";
import Social from "../../../components/Social.vue";

const contactElement = ref<HTMLElement | null>(null);

onMounted(() => {
  if (contactElement.value) {
    transitions.contact.setup(contactElement.value);
  }
});

onUnmounted(() => {
  transitions.contact.destroy();
});
</script>

<template>
  <div class="contact grid" ref="contactElement">
    <div class="contact-content">
      <div class="contact-photo">
        <img class="contact-photo-image" src="/img/me/meoriginal.webp" alt="Cristhian Recalde" />
        <Social variant="background" />
      </div>
      <h2 class="contact-title" v-html="t('lets-work-together')"></h2>
      <p class="contact-subtitle">{{ t("contact-subtitle") }}</p>
      <p class="contact-email">
        <a href="mailto:cry.code@mail.com" data-cursor="circle-white">cry.code@mail.com</a>
      </p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.contact {
  width: 100%;
  max-width: calc(var(--svw) * 100);
  overflow: hidden;
  min-height: calc(var(--lvh) * 100);
  padding: var(--space-outer);
  padding-top: 64px; // clears the fixed header

  @include mixins.mq("md") {
    padding-top: var(--space-xxl);
  }

  &-photo {
    display: flex;
    align-items: flex-end;
    gap: var(--space-md);
    margin-bottom: var(--space-sm);

    @include mixins.mq("sm") {
      flex-direction: column;
      align-items: flex-start;
    }

    &-image {
      width: 96px;
      aspect-ratio: 3 / 4;
      object-fit: cover;
      border-radius: var(--radius-md, 12px);

      @include mixins.mq("sm") {
        width: 128px;
      }
    }
  }

  &-content {
    position: relative;
    padding-top: var(--space-md);
    grid-column: 1 / 13;
    display: flex;
    flex-direction: column;
    gap: var(--space-md);

    @include mixins.mq("sm") {
      grid-column: 1 / 8;
    }

    @include mixins.mq("md") {
      gap: var(--space-xl);
      grid-column: 1 / 6;
      padding-top: var(--space-lg);
    }

    @include mixins.mq("lg") {
      grid-column: 2 / 6;
    }
  }

  &-subtitle,
  &-email {
    font-size: var(--font-size-md);
    line-height: 1.5;

    a {
      font-weight: 700;
      text-decoration: underline;
    }
  }

  &-title {
    font-weight: 900;
    letter-spacing: 0.02em;
    font-size: var(--font-size-title-md);

    @include mixins.mq("sm") {
      font-size: var(--font-size-title-lg);
    }

    @include mixins.mq("xl") {
      font-size: var(--font-size-title-xl);
    }
  }
}
</style>
