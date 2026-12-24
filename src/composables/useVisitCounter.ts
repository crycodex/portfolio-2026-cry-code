import { ref, onMounted } from "vue";

const VISITS_DOC_PATH = ["visitas", "JkHSLw8wOc5J7QRrnKS3"] as const;

export const useVisitCounter = () => {
  const count = ref<number | null>(null);

  onMounted(async () => {
    try {
      // firebase is heavy and only needed here: keep it out of the main bundle
      const [{ doc, getDoc, increment, updateDoc }, { db }] = await Promise.all([
        import("firebase/firestore"),
        import("../firebase/client"),
      ]);
      const visitsRef = doc(db, ...VISITS_DOC_PATH);
      await updateDoc(visitsRef, { contador: increment(1) });
      const snapshot = await getDoc(visitsRef);
      count.value = snapshot.data()?.contador ?? null;
    } catch {
      count.value = null;
    }
  });

  return { count };
};
