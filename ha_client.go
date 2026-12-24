package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type HAConfig struct {
	URL   string
	Token string
}

type BoilerState struct {
	Connected       bool    `json:"connected"`
	BurnerOn        bool    `json:"burner_on"`
	HeatingSupply   float64 `json:"heating_supply"`
	HeatingTarget   float64 `json:"heating_target"`
	HeatingMode     string  `json:"heating_mode"` // "heat" | "off"
	DHWTemp         float64 `json:"dhw_temp"`
	DHWTarget       float64 `json:"dhw_target"`
	DHWMode         string  `json:"dhw_mode"`    // "gas" | "eco"
	SeasonMode      string  `json:"season_mode"` // "Зимний" | "Летний"
	HeatingMaxLimit float64 `json:"heating_max_limit"`
	Error           string  `json:"error,omitempty"`
}

type BoilerStore struct {
	mu    sync.RWMutex
	state BoilerState
}

func NewBoilerStore() *BoilerStore {
	return &BoilerStore{}
}

func (s *BoilerStore) Set(st BoilerState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state = st
}

func (s *BoilerStore) SetError(errMsg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.Connected = false
	s.state.Error = errMsg
}

func (s *BoilerStore) Get() BoilerState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state
}

type HAClient struct {
	cfg    HAConfig
	client *http.Client
}

func NewHAClient(cfg HAConfig) *HAClient {
	return &HAClient{
		cfg: HAConfig{
			URL:   strings.TrimRight(cfg.URL, "/"),
			Token: strings.TrimSpace(cfg.Token),
		},
		client: &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				DisableKeepAlives: true,
			},
		},
	}
}

func (h *HAClient) Enabled() bool {
	return h != nil && h.cfg.URL != "" && h.cfg.Token != ""
}

type haEntityState struct {
	EntityID   string                 `json:"entity_id"`
	State      string                 `json:"state"`
	Attributes map[string]interface{} `json:"attributes"`
}

func (h *HAClient) FetchBoilerState() (BoilerState, error) {
	var res BoilerState
	if !h.Enabled() {
		return res, fmt.Errorf("интеграция Home Assistant отключена в conf.ini")
	}

	req, err := http.NewRequest(http.MethodGet, h.cfg.URL+"/api/states", nil)
	if err != nil {
		return res, err
	}
	req.Header.Set("Authorization", "Bearer "+h.cfg.Token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.client.Do(req)
	if err != nil {
		return res, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return res, fmt.Errorf("Home Assistant вернул статус %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return res, err
	}

	var entities []haEntityState
	if err := json.Unmarshal(body, &entities); err != nil {
		return res, err
	}

	res.Connected = true
	for _, e := range entities {
		switch e.EntityID {
		case "binary_sensor.kotelnaia_kotel_gorelka":
			res.BurnerOn = (e.State == "on")

		case "sensor.kotelnaia_kotel_temperatura_podachi":
			if v, err := strconv.ParseFloat(e.State, 64); err == nil {
				res.HeatingSupply = v
			}

		case "sensor.kotelnaia_kotel_temperatura_kontura_gvs":
			if v, err := strconv.ParseFloat(e.State, 64); err == nil {
				res.DHWTemp = v
			}

		case "sensor.kotelnaia_kotel_predel_temperatury_otopleniia":
			if v, err := strconv.ParseFloat(e.State, 64); err == nil {
				res.HeatingMaxLimit = v
			}

		case "select.kotelnaia_kotel_rezhim_sezona":
			res.SeasonMode = e.State

		case "climate.kotelnaia_kotel_otoplenie":
			res.HeatingMode = e.State
			if t, ok := e.Attributes["temperature"].(float64); ok {
				res.HeatingTarget = t
			}

		case "water_heater.kotelnaia_kotel_boiler_gvs":
			res.DHWMode = e.State
			if t, ok := e.Attributes["temperature"].(float64); ok {
				res.DHWTarget = t
			}
		}
	}

	return res, nil
}

func (h *HAClient) CallService(domain, service string, payload map[string]interface{}) error {
	if !h.Enabled() {
		return fmt.Errorf("интеграция Home Assistant отключена")
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	endpoint := fmt.Sprintf("%s/api/services/%s/%s", h.cfg.URL, domain, service)
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+h.cfg.Token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("сервис %s.%s вернул HTTP %d", domain, service, resp.StatusCode)
	}
	return nil
}

func (h *HAClient) SetHeatingTemp(temp float64) error {
	if temp < 30 || temp > 65 {
		return fmt.Errorf("температура отопления вне диапазона 30..65 °C")
	}
	return h.CallService("climate", "set_temperature", map[string]interface{}{
		"entity_id":   "climate.kotelnaia_kotel_otoplenie",
		"temperature": temp,
	})
}

func (h *HAClient) SetHeatingMode(mode string) error {
	if mode != "heat" && mode != "off" {
		return fmt.Errorf("недопустимый режим отопления: %s", mode)
	}
	return h.CallService("climate", "set_hvac_mode", map[string]interface{}{
		"entity_id": "climate.kotelnaia_kotel_otoplenie",
		"hvac_mode": mode,
	})
}

func (h *HAClient) SetDHWTemp(temp float64) error {
	if temp < 30 || temp > 60 {
		return fmt.Errorf("температура ГВС вне диапазона 30..60 °C")
	}
	return h.CallService("water_heater", "set_temperature", map[string]interface{}{
		"entity_id":   "water_heater.kotelnaia_kotel_boiler_gvs",
		"temperature": temp,
	})
}

func (h *HAClient) SetSeasonMode(season string) error {
	if season != "Зимний" && season != "Летний" {
		return fmt.Errorf("недопустимый режим сезона: %s", season)
	}
	return h.CallService("select", "select_option", map[string]interface{}{
		"entity_id": "select.kotelnaia_kotel_rezhim_sezona",
		"option":    season,
	})
}
