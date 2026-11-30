.PHONY: up down logs ps test test-model clean

up:
	docker compose up --build -d

down:
	docker compose down

logs:
	docker compose logs -f --tail=100

ps:
	docker compose ps

test:
	python3 tests/smoke_test.py

test-model:
	python3 -m unittest tests.test_house_model -v

clean:
	docker compose down -v --remove-orphans
