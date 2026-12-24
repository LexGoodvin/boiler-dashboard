package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"net/http"
)

//go:embed web/*
var webFS embed.FS

func getWebHandler() http.Handler {
	subFS, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	return http.FileServer(http.FS(subFS))
}

func newAppMux(
	tempStore *TempStore,
	localFile string,
	ha *HAClient,
	boilerStore *BoilerStore,
	triggerHAPoll func(),
) *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("/api/temps", makeTempsHandler(tempStore, localFile))

	// GET /api/boiler/state — возвращает актуальные данные котла из HA
	mux.HandleFunc("/api/boiler/state", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(boilerStore.Get())
	})

	// POST /api/boiler/control — отправляет команду в Home Assistant
	// Примеры тела запроса:
	// {"action": "heating_temp", "value": 55}
	// {"action": "heating_mode", "value": "heat"} // "heat" или "off"
	// {"action": "dhw_temp", "value": 50}
	// {"action": "season_mode", "value": "Зимний"} // "Зимний" или "Летний"
	mux.HandleFunc("/api/boiler/control", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !ha.Enabled() {
			http.Error(w, "Home Assistant не настроен", http.StatusServiceUnavailable)
			return
		}

		var cmd struct {
			Action string      `json:"action"`
			Value  interface{} `json:"value"`
		}
		if err := json.NewDecoder(r.Body).Decode(&cmd); err != nil {
			http.Error(w, "некорректный JSON", http.StatusBadRequest)
			return
		}

		var err error
		switch cmd.Action {
		case "heating_temp":
			if v, ok := cmd.Value.(float64); ok {
				err = ha.SetHeatingTemp(v)
			} else {
				err = fmt.Errorf("для heating_temp ожидалось число")
			}
		case "heating_mode":
			if v, ok := cmd.Value.(string); ok {
				err = ha.SetHeatingMode(v)
			} else {
				err = fmt.Errorf("для heating_mode ожидалась строка (heat/off)")
			}
		case "dhw_temp":
			if v, ok := cmd.Value.(float64); ok {
				err = ha.SetDHWTemp(v)
			} else {
				err = fmt.Errorf("для dhw_temp ожидалось число")
			}
		case "season_mode":
			if v, ok := cmd.Value.(string); ok {
				err = ha.SetSeasonMode(v)
			} else {
				err = fmt.Errorf("для season_mode ожидалась строка (Зимний/Летний)")
			}
		default:
			http.Error(w, "неизвестное действие: "+cmd.Action, http.StatusBadRequest)
			return
		}

		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}

		if triggerHAPoll != nil {
			triggerHAPoll()
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	mux.Handle("/", getWebHandler())
	return mux
}
