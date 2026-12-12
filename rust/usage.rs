const METRICS: usize = 3;

fn sum_by_provider(models: &[f64], providers: &mut [f64]) {
    providers.fill(0.);
    for row in models.chunks_exact(METRICS + 1) {
        let first = row[0] as usize * METRICS;
        for (total, value) in providers[first..first + METRICS].iter_mut().zip(&row[1..]) {
            *total += value;
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{METRICS, sum_by_provider};
    use std::cell::RefCell;

    thread_local! {
        static BUFFER: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn reserve(model_count: usize, provider_count: usize) -> *mut f64 {
        BUFFER.with_borrow_mut(|buffer| {
            buffer.resize(model_count * (METRICS + 1) + provider_count * METRICS, 0.);
            buffer.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn rollup(model_count: usize) {
        BUFFER.with_borrow_mut(|buffer| {
            let (models, providers) = buffer.split_at_mut(model_count * (METRICS + 1));
            sum_by_provider(models, providers);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::sum_by_provider;

    #[test]
    fn combines_models_of_the_same_provider_without_mixing_providers() {
        let models = [0., 20., 3., 0.125, 1., 24., 0., 0.5, 0., 63., 7., 0.25];
        let mut providers = [0.; 6];

        sum_by_provider(&models, &mut providers);

        assert_eq!(providers, [83., 10., 0.375, 24., 0., 0.5]);
    }
}
